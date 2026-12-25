// The Slack transport (PLAN PR 5 task 9, spec 5.8): Socket Mode from the person's machine with the person's own Slack
// app. Outbound only: one HTTPS call opens a WebSocket to Slack, button presses arrive on that socket, and cards are
// posted and updated over HTTPS. No port is opened and nothing is hosted.
//
// Everything this file reaches goes through the injected SlackDeps (fetch, WebSocket, the clock, timers, a random
// source), so tests drive it with fakes and never touch a network. realSlackDeps reads globalThis.fetch and
// globalThis.WebSocket when a call is made, never when this module loads.
//
// The protocol, as Slack documents it (not checked against a live workspace here):
//   1. POST https://slack.com/api/apps.connections.open with the app token gives { ok, url }. The address is used only
//      when it is wss: on a host under .slack.com, with no credentials and no other port.
//   2. On the socket: {type:"hello"} means connected. {type:"disconnect"} means Slack is about to close it: a new
//      connection is opened first and the old one is closed once the new one says hello. Every other frame with an
//      envelope_id is acknowledged with {"envelope_id": id} before anything else is done with it.
//   3. Only an `interactive` envelope whose payload is `block_actions` becomes a RemoteDecisionEvent
//      (parseInteractive). Events, slash commands and everything else are acknowledged and dropped.
//   4. A frame larger than 1 MB, a frame that is not text, and a frame that is not JSON are dropped.
//   5. A closed socket is reopened after 1 s, then 2 s, 4 s and so on up to 5 minutes, plus up to 20 percent of jitter.
//      A rejected app token, or an address Align does not accept, stops the transport until its settings change.
//
// What never leaves this file: the two tokens, the socket address (it carries a ticket) and response bodies. status()
// and every error are fixed sentences, at most with one of Slack's own short error words. Cards use plain_text for
// every string, so "<!channel>", "<@U...>" and "<url|text>" inside a title are shown as written and never acted on.
//
// This transport decides nothing. The allowlist, the token and the effect of a press are remote/decisions.ts.
import { validateRemoteControlUrl } from "../engine/remote-control.ts";
import { clipText } from "../engine/watches.ts";
import { CHANNEL_ID, USER_ID, readSlackConfig, slackSetupSha256, type SlackConfig } from "./config.ts";
import { TOKEN_SHAPE } from "./tokens.ts";
import type { RemoteActionCard, RemoteButton, RemoteConfigSummary, RemoteDecisionEvent, RemoteStatus, RemoteTransportFactory, RemoteTransportWithStatus } from "./transport.ts";

export type { SlackConfig };

/** What a socket event carries, as far as this file reads it. */
export interface WebSocketEventLike { data?: unknown; code?: number; reason?: string }
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", fn: (ev: WebSocketEventLike) => void): void;
}
export interface SlackDeps {
  fetch: typeof fetch;
  WebSocket: new (url: string) => WebSocketLike;
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  /** A number from 0 up to 1, for the reconnect jitter. */
  random: () => number;
}

export const SLACK_API = "https://slack.com/api/";
export const MAX_FRAME_BYTES = 1_048_576;
/** Each HTTPS call to Slack is given up after this long. */
export const REQUEST_TIMEOUT_MS = 10_000;
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
export const BACKOFF_JITTER = 0.2;
/** Slack's limits for the text of a header, a section and a button. */
export const HEADER_MAX = 150;
export const SECTION_MAX = 3_000;
export const BUTTON_TEXT_MAX = 75;

export const APP_TOKEN_REJECTED_TEXT = "Slack rejected the app token. Run `align remote slack setup` again.";
export const BOT_TOKEN_REJECTED_TEXT = "Slack rejected the bot token. Run `align remote slack setup` again.";
export const BAD_ADDRESS_TEXT = "Slack gave a connection address Align does not accept, so Align did not connect.";
export const SOCKET_MODE_OFF_TEXT = "Socket Mode is turned off for the Slack app. Turn it on in the app's settings, then run `align remote slack setup` again.";
export const UNREACHABLE_TEXT = "Align could not reach Slack.";
export const TIMED_OUT_TEXT = "Slack did not answer in time.";
export const CONNECTION_LOST_TEXT = "The connection to Slack was lost.";

/** A response body larger than this is not parsed (Slack's answers to these calls are a few hundred bytes). */
const RESPONSE_MAX_CHARS = 256 * 1024;
const BLOCK_ID_MAX = 255;
const BUTTONS_MAX = 5;
/** Envelope ids remembered, so one Slack delivers twice is acknowledged twice and handled once. */
const SEEN_MAX = 256;
const ENVELOPE_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const MESSAGE_TS = /^\d{6,12}\.\d{1,8}$/;
const MESSAGE_REF = /^([CDG][A-Z0-9]{6,20}):(\d{6,12}\.\d{1,8})$/;
const ACTION_ID = /^[A-Za-z0-9_:.-]{1,200}$/;
const SLACK_ERROR = /^[a-z0-9_]{1,60}$/;
/** Slack's answers that mean the token itself is not accepted: trying again cannot help. */
const AUTH_ERRORS: ReadonlySet<string> = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "not_allowed_token_type"]);
const BUTTON_IDS: ReadonlySet<string> = new Set<RemoteButton>(["approve", "deny", "failover", "pause"]);

/**
 * The real doors: the fetch and WebSocket of this Node, looked up on globalThis at each call (so whatever replaced
 * them, such as a test's network guard, is what runs), the system clock and timers, and Math.random for jitter.
 */
export function realSlackDeps(): SlackDeps {
  const Socket = function (url: string): WebSocketLike {
    return new globalThis.WebSocket(url) as unknown as WebSocketLike;
  } as unknown as new (url: string) => WebSocketLike;
  return {
    fetch: ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => globalThis.fetch(input, init)) as typeof fetch,
    WebSocket: Socket,
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    random: () => Math.random(),
  };
}

// ---- Text -----------------------------------------------------------------------------------------------------------

/** At most `max` characters as Slack counts them, cut between whole characters, ending in "..." when cut. */
function cap(s: string, max: number): string {
  const out = clipText(s, max);
  // clipText counts code points; a string of characters outside the basic plane can still be too long for Slack.
  return out.length <= max ? out : clipText(s, Math.floor(max / 2));
}

const oneLine = (s: unknown): string => String(s ?? "").replace(/\s+/g, " ").trim();
const plain = (text: string): { type: "plain_text"; text: string; emoji: false } => ({ type: "plain_text", text, emoji: false });

/**
 * The top-level `text` of a message is the fallback a notification shows, and Slack reads control sequences in it.
 * Escaping &, < and > (Slack's own rule for literal text) keeps "<!channel>" and links from meaning anything there.
 */
function escapeText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Build a safe tap-to-open Remote Control link actions block, or null if the URL fails strict origin validation. */
function remoteControlLinkBlock(url: string | null | undefined, allowedEndpoints?: readonly string[]): Record<string, unknown> | null {
  if (!url) return null;
  const validated = validateRemoteControlUrl(url, { allowedEndpoints });
  // Only HTTPS links can be opened as safe Slack URL buttons.
  if (!validated.ok || validated.protocol !== "https:") return null;
  return {
    type: "actions",
    block_id: "remote_control_link",
    elements: [
      {
        type: "button",
        text: plain("Open in Remote Control"),
        url: validated.url,
      },
    ],
  };
}

/**
 * The Slack message of a card: a header (title, at most 150 characters), one section (the summary and the check
 * labels, at most 3,000), and one row of buttons (label at most 75). Every text object is plain_text. Each button's
 * action_id is its button id and its value is the card's token; the row's block_id is the card's action id. When a
 * live pre-armed `remote_url` is attached and passes strict origin validation, a safe tap-to-open URL button block is
 * appended (untrusted URLs are silently dropped). Pure.
 */
export function cardBlocks(
  card: RemoteActionCard & { remote_url?: string | null; allowed_remote_endpoints?: readonly string[] },
): { text: string; blocks: unknown[] } {
  const title = cap(oneLine(card.title), HEADER_MAX) || "Align";
  const checks = (Array.isArray(card.checks) ? card.checks : []).map(oneLine).filter(Boolean);
  const body = cap([String(card.summary ?? "").trim(), checks.length ? `Checks: ${checks.join(", ")}` : ""].filter(Boolean).join("\n"), SECTION_MAX);
  const buttons = (Array.isArray(card.buttons) ? card.buttons : []).filter((b) => b && BUTTON_IDS.has(b.id)).slice(0, BUTTONS_MAX);
  const blocks: unknown[] = [{ type: "header", text: plain(title) }];
  if (body) blocks.push({ type: "section", text: plain(body) });
  if (buttons.length) {
    blocks.push({
      type: "actions",
      block_id: String(card.action_id).slice(0, BLOCK_ID_MAX),
      elements: buttons.map((b) => ({
        type: "button",
        action_id: b.id,
        text: plain(cap(oneLine(b.label), BUTTON_TEXT_MAX) || b.id),
        value: card.approval_token,
        ...(b.id === "approve" || b.id === "failover" ? { style: "primary" } : {}),
      })),
    });
  }
  const linkBlock = remoteControlLinkBlock(card.remote_url, card.allowed_remote_endpoints);
  if (linkBlock) blocks.push(linkBlock);
  return { text: escapeText(title), blocks };
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/**
 * Read one Socket Mode envelope as a button press. A decision comes back only when the envelope is `interactive`, its
 * payload is `block_actions` with exactly one action, that action's id is one of the four buttons, its value has the
 * token form, its block id is an action id, the user id is a Slack user id, the team is the configured workspace, and
 * the channel and message time are present. Anything else is `{ ignored: why }`. Whether the user may decide is not
 * judged here (remote/decisions.ts checks the allowlist for every transport). Pure.
 */
export function parseInteractive(envelope: unknown, cfg: SlackConfig, now: number): RemoteDecisionEvent | { ignored: string } {
  const env = obj(envelope);
  if (!env || env.type !== "interactive") return { ignored: "not_interactive" };
  const payload = obj(env.payload);
  if (!payload || payload.type !== "block_actions") return { ignored: "not_block_actions" };
  const actions = payload.actions;
  if (!Array.isArray(actions) || actions.length !== 1) return { ignored: "not_one_action" };
  const action = obj(actions[0]);
  if (!action || typeof action.action_id !== "string" || !BUTTON_IDS.has(action.action_id)) return { ignored: "unknown_button" };
  if (typeof action.value !== "string" || !TOKEN_SHAPE.test(action.value)) return { ignored: "no_token" };
  if (typeof action.block_id !== "string" || !ACTION_ID.test(action.block_id)) return { ignored: "no_action" };
  const user = obj(payload.user);
  if (!user || typeof user.id !== "string" || !USER_ID.test(user.id)) return { ignored: "no_user" };
  const team = obj(payload.team);
  if (!team || typeof team.id !== "string" || team.id !== cfg.team_id) return { ignored: "other_workspace" };
  const channel = obj(payload.channel);
  const container = obj(payload.container);
  if (!channel || typeof channel.id !== "string" || !CHANNEL_ID.test(channel.id)) return { ignored: "no_channel" };
  if (!container || typeof container.message_ts !== "string" || !MESSAGE_TS.test(container.message_ts)) return { ignored: "no_message" };
  return {
    transport: "slack",
    actor_id: user.id,
    action_id: action.block_id,
    approval_token: action.value,
    decision: action.action_id as RemoteButton,
    received_at: now,
    team_id: team.id,
    message_ref: `${channel.id}:${container.message_ts}`,
  };
}

/** The socket address Slack gave, when Align accepts it: wss, a host under .slack.com, no credentials, the default port. */
function socketUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2_000) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "wss:" || u.username || u.password) return null;
  if (u.port && u.port !== "443") return null;
  return u.hostname.toLowerCase().endsWith(".slack.com") ? u.href : null;
}

function errorText(code: string): string {
  if (code === "timeout") return TIMED_OUT_TEXT;
  if (code === "network" || code === "bad_response") return UNREACHABLE_TEXT;
  return `Slack answered with an error (${code}).`;
}

const unref = (handle: unknown): void => {
  (handle as { unref?: () => void } | null)?.unref?.();
};

// ---- The transport --------------------------------------------------------------------------------------------------

/**
 * A Slack transport for one configuration. Nothing happens until connect(). disconnect() closes every socket, cancels
 * the reconnect timer and every request in flight, and leaves the state "off"; a transport that was disconnected can be
 * connected again.
 */
export function slackTransport(cfg: SlackConfig, deps: SlackDeps): RemoteTransportWithStatus {
  let state: RemoteStatus["state"] = "off";
  let lastConnectedAt: number | null = null;
  let lastError: string | null = null;
  let reconnects = 0;
  /** True between connect() and disconnect() (or a stop on an error that retrying cannot fix). */
  let wanted = false;
  /** Bumped by connect() and disconnect(): work started before the bump does nothing when it comes back. */
  let generation = 0;
  /** The socket whose close means the connection is gone, and one being set up to replace it. */
  let current: WebSocketLike | null = null;
  let next: WebSocketLike | null = null;
  /** Every socket this transport opened and has not closed or seen close. */
  const sockets = new Set<WebSocketLike>();
  /** Failed attempts in a row; hello resets it. */
  let attempt = 0;
  let retry: unknown = null;
  let opening = false;
  const aborts = new Set<AbortController>();
  const requestTimers = new Set<unknown>();
  let handler: ((ev: RemoteDecisionEvent) => Promise<void>) | null = null;
  const seen: string[] = [];

  async function api(method: string, token: string, body: Record<string, unknown> | null): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
    const ac = new AbortController();
    aborts.add(ac);
    const timer = deps.setTimeout(() => ac.abort(), REQUEST_TIMEOUT_MS);
    unref(timer);
    requestTimers.add(timer);
    try {
      const res = await deps.fetch(`${SLACK_API}${method}`, {
        method: "POST",
        redirect: "error",
        signal: ac.signal,
        headers: { authorization: `Bearer ${token}`, "content-type": body ? "application/json; charset=utf-8" : "application/x-www-form-urlencoded" },
        body: body ? JSON.stringify(body) : "",
      });
      const text = await res.text();
      if (text.length > RESPONSE_MAX_CHARS) return { ok: false, error: "bad_response" };
      const data = obj(JSON.parse(text));
      if (!data) return { ok: false, error: "bad_response" };
      if (data.ok === true) return { ok: true, data };
      return { ok: false, error: typeof data.error === "string" && SLACK_ERROR.test(data.error) ? data.error : "error" };
    } catch {
      // Nothing of the failure is kept: an error message can hold the address or a header.
      return { ok: false, error: ac.signal.aborted ? "timeout" : "network" };
    } finally {
      deps.clearTimeout(timer);
      requestTimers.delete(timer);
      aborts.delete(ac);
    }
  }

  function closeSocket(ws: WebSocketLike): void {
    sockets.delete(ws);
    try {
      ws.close(1000);
    } catch {
      /* a socket that will not close is forgotten all the same */
    }
  }

  function cancelRetry(): void {
    if (retry === null) return;
    deps.clearTimeout(retry);
    retry = null;
  }

  /** Stop for good (until the settings change): retrying cannot fix this. */
  function stop(why: string): void {
    wanted = false;
    generation += 1;
    cancelRetry();
    for (const ws of [...sockets]) closeSocket(ws);
    current = null;
    next = null;
    state = "error";
    lastError = why;
  }

  function scheduleRetry(): void {
    if (!wanted || retry !== null) return;
    const base = Math.min(BACKOFF_BASE_MS * 2 ** Math.min(attempt, 30), BACKOFF_MAX_MS);
    const r = deps.random();
    const jitter = Math.floor((Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0) * BACKOFF_JITTER * base);
    attempt += 1;
    state = "backoff";
    retry = deps.setTimeout(() => {
      retry = null;
      if (!wanted) return;
      reconnects += 1;
      void open(null);
    }, base + jitter);
    unref(retry);
  }

  function onHello(ws: WebSocketLike): void {
    if (ws === next) {
      // The replacement is up: it takes over, and only now is the old connection closed.
      const old = current;
      current = ws;
      next = null;
      if (old) closeSocket(old);
    }
    if (ws !== current) return;
    state = "connected";
    attempt = 0;
    lastConnectedAt = deps.now();
    lastError = null;
  }

  function onClose(ws: WebSocketLike): void {
    if (!sockets.delete(ws)) return;
    if (ws === next) {
      next = null;
      return;
    }
    if (ws !== current) return;
    current = null;
    if (next) {
      current = next;
      next = null;
      state = "connecting";
      return;
    }
    if (!wanted) return;
    lastError = CONNECTION_LOST_TEXT;
    scheduleRetry();
  }

  function onFrame(ws: WebSocketLike, data: unknown): void {
    if (!sockets.has(ws) || typeof data !== "string") return;
    if (data.length > MAX_FRAME_BYTES || Buffer.byteLength(data, "utf8") > MAX_FRAME_BYTES) return;
    let frame: Record<string, unknown> | null;
    try {
      frame = obj(JSON.parse(data));
    } catch {
      return;
    }
    if (!frame) return;
    if (frame.type === "hello") return onHello(ws);
    if (frame.type === "disconnect") {
      if (ws !== current || !wanted) return;
      if (frame.reason === "link_disabled") return stop(SOCKET_MODE_OFF_TEXT);
      if (!next && !opening) {
        reconnects += 1;
        void open(ws);
      }
      return;
    }
    const id = frame.envelope_id;
    if (typeof id !== "string" || !ENVELOPE_ID.test(id)) return;
    // Acknowledge first: Slack waits about 3 seconds for it, whatever the handler does afterwards.
    try {
      ws.send(JSON.stringify({ envelope_id: id }));
    } catch {
      return;
    }
    if (seen.includes(id)) return;
    seen.push(id);
    if (seen.length > SEEN_MAX) seen.shift();
    if (frame.type !== "interactive" || !handler) return;
    const ev = parseInteractive(frame, cfg, deps.now());
    if ("ignored" in ev) return;
    try {
      void handler(ev).catch(() => undefined);
    } catch {
      /* a handler that throws must not take the socket down */
    }
  }

  /** One connection attempt. `replacing` is the connection Slack asked to refresh; it stays in use until the new one is up. */
  async function open(replacing: WebSocketLike | null): Promise<void> {
    const gen = generation;
    opening = true;
    try {
      if (!replacing) state = "connecting";
      const r = await api("apps.connections.open", cfg.app_token, null);
      if (gen !== generation || !wanted) return;
      if (!r.ok) {
        if (AUTH_ERRORS.has(r.error)) return stop(APP_TOKEN_REJECTED_TEXT);
        lastError = errorText(r.error);
        // A refresh that failed leaves the old connection in place; when Slack closes it, the close reconnects.
        if (!replacing || current !== replacing) scheduleRetry();
        return;
      }
      const url = socketUrl(r.data.url);
      if (!url) return stop(BAD_ADDRESS_TEXT);
      let ws: WebSocketLike;
      try {
        ws = new deps.WebSocket(url);
      } catch {
        lastError = UNREACHABLE_TEXT;
        if (!replacing || current !== replacing) scheduleRetry();
        return;
      }
      sockets.add(ws);
      ws.addEventListener("message", (ev) => onFrame(ws, ev?.data));
      ws.addEventListener("close", () => onClose(ws));
      ws.addEventListener("error", () => {
        if (sockets.has(ws)) lastError = CONNECTION_LOST_TEXT;
      });
      if (replacing && current === replacing) next = ws;
      else {
        // A first connection, or the old one closed while this one was being set up.
        cancelRetry();
        current = ws;
        state = "connecting";
      }
    } finally {
      opening = false;
    }
  }

  async function post(text: string, blocks: unknown[]): Promise<{ ok: boolean; ref?: string }> {
    if (!wanted) return { ok: false };
    const r = await api("chat.postMessage", cfg.bot_token, { channel: cfg.channel_id, text, blocks, unfurl_links: false, unfurl_media: false });
    if (!r.ok) {
      lastError = AUTH_ERRORS.has(r.error) ? BOT_TOKEN_REJECTED_TEXT : errorText(r.error);
      return { ok: false };
    }
    const ts = r.data.ts;
    if (typeof ts !== "string" || !MESSAGE_TS.test(ts)) return { ok: false };
    const channel = typeof r.data.channel === "string" && CHANNEL_ID.test(r.data.channel) ? r.data.channel : cfg.channel_id;
    return { ok: true, ref: `${channel}:${ts}` };
  }

  return {
    kind: "slack",
    async connect(): Promise<void> {
      if (wanted) return;
      if (!cfg.enabled) {
        state = "off";
        return;
      }
      wanted = true;
      generation += 1;
      attempt = 0;
      lastError = null;
      await open(null);
    },
    async disconnect(): Promise<void> {
      wanted = false;
      generation += 1;
      cancelRetry();
      for (const ac of [...aborts]) ac.abort();
      for (const t of [...requestTimers]) deps.clearTimeout(t);
      requestTimers.clear();
      for (const ws of [...sockets]) closeSocket(ws);
      current = null;
      next = null;
      state = "off";
    },
    async sendAlert(
      title,
      body,
      _severity,
      opts?: { remote_url?: string | null; allowed_remote_endpoints?: readonly string[] },
    ): Promise<{ ok: boolean; ref?: string }> {
      const head = cap(oneLine(title), HEADER_MAX) || "Align";
      const rest = cap(String(body ?? "").trim(), SECTION_MAX);
      const blocks: unknown[] = [{ type: "header", text: plain(head) }];
      if (rest) blocks.push({ type: "section", text: plain(rest) });
      const linkBlock = remoteControlLinkBlock(opts?.remote_url, opts?.allowed_remote_endpoints);
      if (linkBlock) blocks.push(linkBlock);
      return post(escapeText(head), blocks);
    },
    async sendApprovalCard(card): Promise<{ ok: boolean; ref?: string }> {
      const { text, blocks } = cardBlocks(card);
      return post(text, blocks);
    },
    onDecision(fn): void {
      handler = fn;
    },
    status(): RemoteStatus {
      return { kind: "slack", state, last_connected_at: lastConnectedAt, last_error: lastError, reconnects };
    },
    async resolve(ref, text): Promise<void> {
      const m = MESSAGE_REF.exec(String(ref));
      if (!m || !wanted) return;
      const line = cap(String(text ?? "").trim(), SECTION_MAX) || "Done.";
      const r = await api("chat.update", cfg.bot_token, { channel: m[1], ts: m[2], text: escapeText(cap(oneLine(line), HEADER_MAX)), blocks: [{ type: "section", text: plain(line) }] });
      if (!r.ok) lastError = AUTH_ERRORS.has(r.error) ? BOT_TOKEN_REJECTED_TEXT : errorText(r.error);
    },
  };
}

// ---- The factory ----------------------------------------------------------------------------------------------------

/**
 * The transports of a supervision home, from `<home>/remote/slack.json` (remote/config.ts readSlackConfig): one Slack
 * transport when the file is valid and enabled, none otherwise. The summary lists who may decide and never a token,
 * and names the setup confirmation the file carries with the hash it must cover: the factory has no ledger, so the
 * worker checks that proof before it connects the transport or lets anyone decide (workers/watchdog.ts).
 * `mtimeKey` changes with the file, so the worker knows when to reconnect. A file that is present but refused is
 * reported in `faults` with its fixed sentence. Reads one file; connects nothing.
 */
export function slackFactory(deps: SlackDeps = realSlackDeps(), platform: NodeJS.Platform = process.platform): RemoteTransportFactory {
  return (home) => {
    const read = readSlackConfig(home, platform);
    const mtimeKey = `slack:${read.state}:${read.key}`;
    if (read.state === "absent") return { transports: [], config: [], mtimeKey };
    if (read.state === "bad") return { transports: [], config: [], mtimeKey, faults: [{ kind: "slack", why: read.why }] };
    const cfg = read.cfg;
    const summary: RemoteConfigSummary = {
      kind: "slack", enabled: cfg.enabled, team_id: cfg.team_id, channel_id: cfg.channel_id, allowed_user_ids: [...cfg.allowed_user_ids],
      proof_id: cfg.proof_id, setup_sha256: slackSetupSha256(cfg),
    };
    return { transports: cfg.enabled ? [slackTransport(cfg, deps)] : [], config: [summary], mtimeKey };
  };
}

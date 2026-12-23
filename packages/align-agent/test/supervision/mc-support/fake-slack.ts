// A fake Slack for Mission Control tests (PLAN PR 5 task 9): a fetch that answers Slack Web API calls from a script
// and records them, a WebSocket class a test drives by hand, and timers that fire only when a test says so. Every
// token, workspace, channel, user, message time and ticket in this file is SYNTHETIC. Nothing here opens a
// connection, starts a program or sets a real timer.
//
// The transport under test (src/supervision/remote/slack.ts) reaches the outside only through SlackDeps, so with these
// deps it cannot touch a network. The global fetch and WebSocket stay the throwing stubs of no-network.ts.
import type { DatabaseSync } from "node:sqlite";
import { bindConfirmation, newestBoundConfirmationWithPrefix, recordConfirmation } from "../../../src/supervision/engine/confirm.ts";
import { slackSetupBinding, slackSetupSha256, writeSlackConfig, type SlackConfig } from "../../../src/supervision/remote/config.ts";
import type { RemoteConfigSummary } from "../../../src/supervision/remote/transport.ts";
import { setupRequest } from "../../../src/supervision/remote-cli.ts";
import type { SlackDeps, WebSocketEventLike, WebSocketLike } from "../../../src/supervision/remote/slack.ts";
import { FAKE_DEVICE_ID, MC_T0, fakeSignature, fakeVerifier } from "./fixtures.ts";

export const TEAM = "T0TEST0001";
export const CHANNEL = "C0TEST0001";
export const APPROVER = "U0TEST0001";
export const STRANGER = "U0OTHER001";
export const APP_TOKEN = "xapp-1-A0TEST-0000000000-synthetic0000";
export const BOT_TOKEN = "xoxb-0000-TEST-synthetic0000";
export const SOCKET_URL = "wss://wss-primary.slack.com/link/?ticket=t-1";
export const FIRST_TS = "1700000000.000100";

/** A valid Slack configuration with synthetic values. It names no setup approval: align-d does not use it as it is. */
export function slackConfig(over: Partial<SlackConfig> = {}): SlackConfig {
  return { v: 1, enabled: true, app_token: APP_TOKEN, bot_token: BOT_TOKEN, team_id: TEAM, channel_id: CHANNEL, allowed_user_ids: [APPROVER], created_at: 1_700_000_000_000, proof_id: null, ...over };
}

let confirmedN = 0;

/**
 * What `align remote slack setup` leaves in the ledger for these settings: the person's approval (signed by the fake
 * approval key of fixtures.ts, which fakeVerifier() accepts), recorded and spent on the channel. Returns the settings
 * with that approval's id. Each call is a new decision, a few milliseconds after `now`.
 */
export function confirmSlackSetup(db: DatabaseSync, cfg: SlackConfig, now: number = MC_T0): SlackConfig {
  const request = setupRequest(cfg);
  const decided_at = now + (confirmedN++ % 1_000);
  const payload = JSON.stringify({ v: 1, kind: request.kind, what: request.what, device_id: FAKE_DEVICE_ID, decided_at });
  const id = recordConfirmation(db, request, { method: "touch_id", payload, signature: fakeSignature(FAKE_DEVICE_ID, payload), decided_at }, "human_cli", null, fakeVerifier(), decided_at);
  bindConfirmation(db, id, slackSetupBinding(cfg.channel_id), decided_at);
  return { ...cfg, proof_id: id };
}

/**
 * confirmSlackSetup, once per ledger: when the ledger already holds a setup approval (align-d starting again on the
 * same ledger), the settings come back with that approval and nothing is recorded.
 */
export function confirmedSlackOnce(db: DatabaseSync, cfg: SlackConfig, now: number = MC_T0): SlackConfig {
  const have = newestBoundConfirmationWithPrefix(db, "cli_override", "remote_setup:");
  return have ? { ...cfg, proof_id: have } : confirmSlackSetup(db, cfg, now);
}

/** The summary slackFactory gives the worker for these settings (who may decide, the proof they name; never a token). */
export function slackSummary(cfg: SlackConfig): RemoteConfigSummary {
  return {
    kind: "slack", enabled: cfg.enabled, team_id: cfg.team_id, channel_id: cfg.channel_id, allowed_user_ids: [...cfg.allowed_user_ids],
    proof_id: cfg.proof_id, setup_sha256: slackSetupSha256(cfg),
  };
}

/** Write confirmed settings into a supervision home (confirmSlackSetup, then the settings file). Returns them. */
export function writeConfirmedSlack(db: DatabaseSync, home: string, over: Partial<SlackConfig> = {}, now: number = MC_T0): SlackConfig {
  const cfg = confirmSlackSetup(db, slackConfig(over), now);
  writeSlackConfig(home, cfg);
  return cfg;
}

export interface FakeSlackRequest {
  url: string;
  /** The API method: the last part of the URL, such as "chat.postMessage". */
  method: string;
  http: string;
  headers: Record<string, string>;
  redirect: string | undefined;
  body: string;
  /** The body parsed as JSON, or null. */
  json: Record<string, unknown> | null;
  /** True once the caller aborted the request (its time limit fired, or the transport was disconnected). */
  aborted: boolean;
}

type Listener = (ev: WebSocketEventLike) => void;

/** One socket the transport opened. The test plays Slack: open(), hello(), message(), serverClose(). */
export class FakeSocket implements WebSocketLike {
  readonly url: string;
  readyState = 0;
  /** Every frame the transport sent, in order. */
  readonly sent: string[] = [];
  /** Set when the transport closed the socket. */
  closedBy: { code: number | undefined } | null = null;
  private readonly listeners: Record<string, Listener[]> = { open: [], message: [], close: [], error: [] };

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedBy = { code };
    for (const fn of this.listeners.close) fn({ code: code ?? 1000 });
  }

  addEventListener(type: "open" | "message" | "close" | "error", fn: Listener): void {
    this.listeners[type].push(fn);
  }

  /** The connection is up. */
  open(): void {
    this.readyState = 1;
    for (const fn of this.listeners.open) fn({});
  }

  /** Slack sends one frame (an object is sent as JSON; a string as it is). */
  message(data: unknown): void {
    const text = typeof data === "string" ? data : JSON.stringify(data);
    for (const fn of this.listeners.message) fn({ data: text });
  }

  /** A frame that is not text (the transport must drop it). */
  binary(data: Uint8Array): void {
    for (const fn of this.listeners.message) fn({ data });
  }

  hello(): void {
    if (this.readyState === 0) this.open();
    this.message({ type: "hello", num_connections: 1 });
  }

  /** Slack (or the network) closes the connection. */
  serverClose(code = 1006): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const fn of this.listeners.close) fn({ code });
  }

  /** The envelope ids the transport acknowledged, in order. */
  acks(): string[] {
    return this.sent.map((s) => (JSON.parse(s) as { envelope_id?: string }).envelope_id ?? "");
  }
}

export interface FakeTimer { ms: number; fn: () => void; cleared: boolean; fired: boolean }
type Script = unknown | ((req: FakeSlackRequest) => unknown | Promise<unknown>);

export interface FakeSlack {
  deps: SlackDeps;
  /** Every Web API call, in order. */
  readonly requests: FakeSlackRequest[];
  /** Every socket opened, in order. */
  readonly sockets: FakeSocket[];
  readonly timers: FakeTimer[];
  /** The clock deps.now reads. */
  now: number;
  /** What deps.random returns (0 by default, so backoff has no jitter). */
  random: number;
  /** Script one API method: a JSON body, or a function of the request (it may return a promise that never settles). */
  answer(method: string, script: Script): void;
  /** Timers that are neither cleared nor fired. */
  pending(): FakeTimer[];
  /** Fire one pending timer. */
  fire(t: FakeTimer): void;
  calls(method: string): FakeSlackRequest[];
  /** The newest socket. */
  socket(): FakeSocket;
  /** Let queued promise callbacks run. */
  flush(): Promise<void>;
}

/** An answer that never arrives (until the request is aborted). */
export const never = (): Promise<unknown> => new Promise(() => undefined);

/**
 * The fake. By default apps.connections.open answers the synthetic socket address, chat.postMessage a message time
 * that goes up by one each call (the first is FIRST_TS), chat.update and auth.test ok. A method with no script answers
 * { ok: false, error: "unknown_method" }.
 */
export function fakeSlack(o: { now?: number } = {}): FakeSlack {
  const requests: FakeSlackRequest[] = [];
  const sockets: FakeSocket[] = [];
  const timers: FakeTimer[] = [];
  let posted = 0;
  const scripts = new Map<string, Script>([
    ["apps.connections.open", { ok: true, url: SOCKET_URL }],
    ["chat.postMessage", () => ({ ok: true, channel: CHANNEL, ts: `1700000000.${String(100 + posted++).padStart(6, "0")}` })],
    ["chat.update", { ok: true }],
    ["auth.test", { ok: true, team_id: TEAM }],
  ]);
  const fake: FakeSlack = {
    requests, sockets, timers,
    now: o.now ?? 1_700_000_000_000,
    random: 0,
    answer(method, script) {
      scripts.set(method, script);
    },
    pending: () => timers.filter((t) => !t.cleared && !t.fired),
    fire(t) {
      if (t.cleared || t.fired) throw new Error("fakeSlack: that timer is not pending");
      t.fired = true;
      t.fn();
    },
    calls: (method) => requests.filter((r) => r.method === method),
    socket() {
      const s = sockets[sockets.length - 1];
      if (!s) throw new Error("fakeSlack: no socket was opened");
      return s;
    },
    async flush() {
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    deps: {
      fetch: (async (input: unknown, init: { method?: string; headers?: Record<string, string>; body?: unknown; redirect?: string; signal?: AbortSignal } = {}) => {
        const url = String(input);
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
        const body = typeof init.body === "string" ? init.body : "";
        let json: Record<string, unknown> | null = null;
        try {
          json = body ? (JSON.parse(body) as Record<string, unknown>) : null;
        } catch {
          json = null;
        }
        const req: FakeSlackRequest = { url, method: url.slice(url.lastIndexOf("/") + 1), http: init.method ?? "GET", headers, redirect: init.redirect, body, json, aborted: false };
        requests.push(req);
        const script = scripts.get(req.method);
        const aborted = new Promise<never>((_resolve, reject) => {
          const signal = init.signal;
          if (!signal) return;
          const fail = (): void => {
            req.aborted = true;
            reject(Object.assign(new Error("The operation was aborted (synthetic)."), { name: "AbortError" }));
          };
          if (signal.aborted) fail();
          else signal.addEventListener("abort", fail, { once: true });
        });
        const answered = Promise.resolve(typeof script === "function" ? (script as (r: FakeSlackRequest) => unknown)(req) : script ?? { ok: false, error: "unknown_method" });
        const out = await Promise.race([answered, aborted]);
        if (typeof out === "string") return new Response(out, { status: 200 });
        return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
      WebSocket: class extends FakeSocket {
        constructor(url: string) {
          super(url);
          sockets.push(this);
        }
      },
      now: () => fake.now,
      setTimeout: (fn, ms) => {
        const t: FakeTimer = { ms, fn, cleared: false, fired: false };
        timers.push(t);
        return t;
      },
      clearTimeout: (handle) => {
        if (handle && typeof handle === "object") (handle as FakeTimer).cleared = true;
      },
      random: () => fake.random,
    },
  };
  return fake;
}

/** The button press Slack delivers over the socket: an `interactive` envelope with a block_actions payload. */
export function pressEnvelope(o: {
  envelope_id?: string; user?: string; team?: string; channel?: string; ts?: string;
  /** The button id: approve, deny, failover or pause. */
  button: string;
  /** The value of the button: the card's token. */
  token: string;
  /** The card's block id: the action id. */
  action_id: string;
}): Record<string, unknown> {
  return {
    envelope_id: o.envelope_id ?? "e1",
    type: "interactive",
    accepts_response_payload: false,
    payload: {
      type: "block_actions",
      user: { id: o.user ?? APPROVER, username: "synthetic-user" },
      team: { id: o.team ?? TEAM, domain: "synthetic-team" },
      channel: { id: o.channel ?? CHANNEL, name: "synthetic-channel" },
      container: { type: "message", message_ts: o.ts ?? FIRST_TS, channel_id: o.channel ?? CHANNEL },
      actions: [{ type: "button", action_id: o.button, block_id: o.action_id, value: o.token, action_ts: "1700000001.000000" }],
    },
  };
}

interface Block { type: string; text?: { type: string; text: string }; block_id?: string; elements?: { type: string; action_id: string; value: string; text: { type: string; text: string } }[] }

/** A posted message's blocks, and what a test usually wants from them. */
export function readCard(req: FakeSlackRequest): { text: string; header: string; section: string; block_id: string; buttons: { id: string; label: string; value: string }[]; token: string; ref: string | null; blocks: Block[] } {
  const body = req.json ?? {};
  const blocks = (Array.isArray(body.blocks) ? body.blocks : []) as Block[];
  const actions = blocks.find((b) => b.type === "actions");
  const buttons = (actions?.elements ?? []).map((e) => ({ id: e.action_id, label: e.text.text, value: e.value }));
  return {
    text: String(body.text ?? ""),
    header: blocks.find((b) => b.type === "header")?.text?.text ?? "",
    section: blocks.find((b) => b.type === "section")?.text?.text ?? "",
    block_id: actions?.block_id ?? "",
    buttons,
    token: buttons[0]?.value ?? "",
    ref: typeof body.channel === "string" && typeof body.ts === "string" ? `${body.channel}:${body.ts}` : null,
    blocks,
  };
}

/** Every `type` of a text object anywhere in a message body (a card must use plain_text only). */
export function textTypes(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) textTypes(v, out);
  else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.text === "string" && typeof o.type === "string") out.push(o.type);
    for (const v of Object.values(o)) textTypes(v, out);
  }
  return out;
}

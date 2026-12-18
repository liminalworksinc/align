// The remote transport contract (spec 5.8, PLAN PR 5 task 9): the types every away-from-the-desk channel implements,
// so Slack Socket Mode ships first and another channel can be added without touching the engine. Types only: nothing
// here runs, connects or reads a file.
//
// A transport is outbound only. It posts alerts and approval cards, and hands back a RemoteDecisionEvent for each button
// press it receives. It never decides anything itself: the allowlist, the single-use token, the message binding and the
// effect all live in remote/decisions.ts and remote/tokens.ts, so every transport gets the same checks.
import type { RemoteKind } from "../engine/confirm.ts";

export type { RemoteKind };

/** The buttons a card can carry. A failover card labels `deny` as Hold. */
export type RemoteButton = "approve" | "deny" | "failover" | "pause";

/** One card with buttons. Every string is already scrubbed for leaving the machine; `approval_token` is the only secret. */
export interface RemoteActionCard {
  /** What the card is about: a held send (ea_...), a failover (fo_...), "test", or a relax request. */
  action_id: string;
  mission_id: string | null;
  severity: "high" | "medium" | "low";
  title: string;
  /** Plain lines: channel, masked recipient, scrubbed subject. Never a body, never source code. */
  summary: string;
  /** Generic check labels, such as "No secrets found". */
  checks: string[];
  /** Single use, bound to (action, payload hash, expiry) by remote/tokens.ts. The value of every button. */
  approval_token: string;
  buttons: { id: RemoteButton; label: string }[];
}

/** One button press, as the transport read it. Nothing in it is trusted until remote/decisions.ts has checked it. */
export interface RemoteDecisionEvent {
  transport: RemoteKind;
  /** The account that pressed the button (Slack: a user id). Checked against the configured allowlist. */
  actor_id: string;
  action_id: string;
  approval_token: string;
  decision: RemoteButton;
  /** A short reply typed on the phone. Not read yet (deferred). */
  steer_text?: string;
  received_at: number;
  /** The workspace the actor belongs to (Slack: a team id), or null when the transport has none. */
  team_id: string | null;
  /** The message the button was on: "<channel>:<ts>" for Slack. Must be the card align-d itself posted. */
  message_ref: string;
}

export interface RemoteTransport {
  readonly kind: RemoteKind;
  /** Outbound only. Resolves once the first attempt has ended; a failed attempt is retried in the background. */
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  sendAlert(title: string, body: string, severity: "high" | "medium" | "low"): Promise<{ ok: boolean; ref?: string }>;
  sendApprovalCard(card: RemoteActionCard): Promise<{ ok: boolean; ref?: string }>;
  onDecision(handler: (ev: RemoteDecisionEvent) => Promise<void>): void;
}

/** What /health and `align remote slack status` may show about a transport: states and fixed sentences, never a token. */
export interface RemoteStatus {
  kind: RemoteKind;
  state: "off" | "connecting" | "connected" | "backoff" | "error";
  last_connected_at: number | null;
  last_error: string | null;
  reconnects: number;
}

export interface RemoteTransportWithStatus extends RemoteTransport {
  status(): RemoteStatus;
  /** Replace a card this transport posted with one result line; its buttons are removed. */
  resolve(ref: string, text: string): Promise<void>;
}

/** A transport's configuration as the worker needs it: who may decide and where cards go. Never a token. */
export interface RemoteConfigSummary {
  kind: RemoteKind;
  enabled: boolean;
  /** The workspace a decision must come from, or null when the transport has none. */
  team_id: string | null;
  channel_id: string | null;
  allowed_user_ids: string[];
  /**
   * The person's setup confirmation the settings name (an "hc_" id), and the SHA-256 that confirmation must have
   * signed for these settings (remote/config.ts slackSetupSha256). The worker uses a transport and its approvers only
   * while the confirmation verifies for that hash (PLAN B10 rule 5). Null: the settings carry no proof.
   */
  proof_id: string | null;
  setup_sha256: string | null;
}

/** What a factory built from the files under `<home>/remote`. */
export interface RemoteSet {
  /** One transport per enabled, valid configuration. Not connected yet. */
  transports: RemoteTransportWithStatus[];
  config: RemoteConfigSummary[];
  /** Changes whenever a configuration file changes (or appears, or goes away). The worker reconnects when it differs. */
  mtimeKey: string;
  /** A configuration that is present but was refused, with a fixed sentence saying why. Never text from the file. */
  faults?: { kind: RemoteKind; why: string }[];
}

/** Builds the transports of a supervision home from `<home>/remote/*.json`. Reads files; opens no connection. */
export type RemoteTransportFactory = (home: string) => RemoteSet;

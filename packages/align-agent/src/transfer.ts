// Sharing above metadata (specs/align/transfer-authorization.md). A person turns each kind on in the browser. This
// machine reads those choices, and asks Align for a single-use grant before every send: it names the SHA-256 of exactly
// what will be sent, so neither an agent nor an older choice can send anything else under it.
import crypto from "node:crypto";
import { api, clockOffset, loadCredentials, type Resp } from "./api.ts";
import type { Ctx } from "./context.ts";
import { decisionWindowStart } from "./decision-model.ts";

/** RFC 8785 canonical JSON: keys in code unit order, numbers and strings as JSON.stringify prints them. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Of the body as it goes over the wire (JSON drops undefined fields). */
export const transferDigest = (body: unknown): string =>
  crypto.createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(body)))).digest("hex");

export interface Grant {
  headers: { "align-grant": string };
  /** It has not expired by this machine's own clocks. */
  live: () => boolean;
}

/** Ask to send exactly `body`. No grant means nothing is sent: `status` says why (403 is a choice, not an outage). */
export async function requestGrant(ctx: Ctx, ws: string, about: { capability: "activity_names" | "finding" | "excerpt"; session_key: string; epoch_id?: string },
  body: unknown, opts: { timeoutMs?: number; deadline?: number } = {}): Promise<{ grant: Grant | null; status: number; error: string | null }> {
  const remaining = decisionWindowStart();
  const r = await api(ctx, "POST", `/api/v2/workspaces/${encodeURIComponent(ws)}/grants`, {
    ...opts, body: { ...about, recipient: "align", digest: transferDigest(body) }, redirect: "error",
  });
  const id = r.json?.grant_id;
  const ms = r.json?.expires_in_ms;
  const ok = r.status === 201 && typeof id === "string" && /^[a-f0-9]{32}$/.test(id) && Number.isSafeInteger(ms) && ms > 0;
  return { grant: ok ? { headers: { "align-grant": id }, live: () => remaining(ms) > 0 } : null, status: r.status, error: r.json?.error ?? null };
}

/** The write was refused because of its grant: nothing was stored, and a new grant may be asked for. */
export const grantRefused = (r: Resp | null): boolean => r?.status === 409 && typeof r.json?.error === "string" && r.json.error.startsWith("grant_");

export interface SharingChoices {
  device: string;
  results: { available: boolean; enabled: boolean; since: string | null };
  excerpts: { available: boolean; enabled: boolean; revision: number };
}

/** What this device's person has turned on in the browser, or null when Align can't say (offline, or an older server). */
export async function readSharingChoices(ctx: Ctx, opts: { timeoutMs?: number; deadline?: number } = {}): Promise<SharingChoices | null> {
  const device = loadCredentials(ctx.home)?.device_id;
  if (!device) return null;
  const r = await api(ctx, "GET", "/api/v2/devices/self/data-sharing", { ...opts, redirect: "error" }).catch(() => null);
  const { results, excerpts } = r?.json ?? {};
  if (r?.status !== 200 || typeof results?.enabled !== "boolean" || typeof excerpts?.enabled !== "boolean" || !Number.isSafeInteger(excerpts.revision)
    || loadCredentials(ctx.home)?.device_id !== device) return null;
  const since = results.enabled ? Date.parse(String(results.enabled_since)) : NaN;
  return {
    device,
    // The server's time, put on this machine's clock, which turn starts are measured on.
    results: { available: results.available === true, enabled: results.enabled, since: Number.isNaN(since) ? null : new Date(since - clockOffset(ctx.home)).toISOString() },
    excerpts: { available: excerpts.available === true, enabled: excerpts.enabled, revision: excerpts.revision },
  };
}

/** Where a person turns a kind of sharing on for this device. */
export function approvalLink(ctx: Ctx, share: "results" | "excerpts"): string {
  const c = loadCredentials(ctx.home)!;
  return `${c.server_url}/app/devices?${new URLSearchParams({ device: c.device_id, share })}`;
}

import { z } from "zod";
import type { DevicePrincipal } from "./devices";
import { badRequest, forbidden } from "./errors";
import { deviceAuth, readJson, requireRecentSignIn, webAuth, webWrite } from "./http";
import { RELAY_ACTIONS } from "./v3-approval.mts";
import { needLiveRelay, type Decider } from "./v3-live-relay";

// Input shapes and the two kinds of caller for /api/v2/v3/relay. Every route checks the relay is on before it reads
// a credential, so a server without it answers 404 (off) or 503 (database too old) and nothing else.

export const workspaceId = z.string().regex(/^ws_[A-Za-z0-9_-]{1,90}$/);
export const identifier = z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const action = z.enum(RELAY_ACTIONS);
/** What the approval helper on a person's computer signed: its canonical payload and the signature over it. */
export const signed = z.strictObject({ payload: z.string().min(1).max(4096), signature: z.string().min(1).max(256) });

export async function input<T>(req: Request, schema: z.ZodType<T>, max = 16 * 1024): Promise<T> {
  const parsed = schema.safeParse(await readJson(req, max));
  if (!parsed.success) throw badRequest("Those request fields are not valid.");
  return parsed.data;
}
export const noStore = (data: unknown) => Response.json(data, { headers: { "Cache-Control": "no-store" } });
export function workspaceOf(req: Request): string {
  const parsed = workspaceId.safeParse(new URL(req.url).searchParams.get("workspace_id") ?? "");
  if (!parsed.success) throw badRequest("Those request fields are not valid.");
  return parsed.data;
}

export type Caller = { user: string; device?: DevicePrincipal };

/** A paired device. */
export async function relayDevice(req: Request): Promise<DevicePrincipal> {
  needLiveRelay();
  return deviceAuth(req);
}

/** A device or a signed-in browser, for reading and for actions that only ever stop something. */
export async function relayCaller(req: Request, writing: boolean): Promise<Caller> {
  needLiveRelay();
  if (req.headers.get("authorization") !== null) {
    const device = await deviceAuth(req);
    return { user: device.user.id, device };
  }
  const p = writing ? await webWrite(req) : await webAuth(req);
  return { user: p.user.id };
}

/**
 * The person deciding. From a browser: a same-site request from a session signed in within the last 15 minutes. From
 * a device: whatever its owner signed in the approval window, which the relay verifies before it believes it. A
 * device with nothing signed is refused there.
 */
export async function relayDecider(req: Request, what: string, signedDecision?: unknown): Promise<Decider> {
  needLiveRelay();
  if (req.headers.get("authorization") !== null) return { via: "device", device: await deviceAuth(req), signed: signedDecision };
  if (req.headers.get("origin") === null) throw forbidden("browser_required", "Use a signed-in browser.");
  const p = await webWrite(req);
  requireRecentSignIn(p, what);
  return { via: "browser", user: p.user.id };
}

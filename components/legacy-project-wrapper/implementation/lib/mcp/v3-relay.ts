import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { RELAY_SCOPE } from "../oauth/mcp-authority.mts";
import { V2Error, notFound } from "../v2/errors";
import { cancelV3Request, enqueueV3Request, listV3Sessions, pollV3Request, type App } from "../v2/v3-relay";

function actor(ctx: ServerContext): App {
  const auth = ctx.http?.authInfo, e = auth?.extra;
  if (!auth?.scopes.includes(RELAY_SCOPE) || e?.kind !== "app" || typeof e.uid !== "string" || typeof e.grant !== "string" ||
      !Array.isArray(e.workspaces) || e.workspaces.length !== 1 || typeof e.workspaces[0] !== "string" || !Number.isFinite(auth.expiresAt)) throw notFound();
  return { ws: e.workspaces[0], user: e.uid, grant: e.grant, expires: auth.expiresAt! * 1000 };
}
const id = z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
const proposal = { target_id: id, digest: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().min(1).max(4096), idempotency_key: id };
const sendInput = z.strictObject(proposal);
const planInput = z.strictObject({ ...proposal, parent_request_id: id.optional() });
const receiptInput = z.strictObject({ id });
const cancelInput = z.strictObject({ action: z.literal("cancel"), id });

export function registerV3Relay(server: McpServer) {
  function add(name: string, description: string, inputSchema: z.ZodObject, readOnlyHint: boolean,
    handle: (app: App, input: unknown) => Record<string, unknown> | Promise<Record<string, unknown>>) {
    server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false } }, async (args, ctx) => {
      try {
        const out = await handle(actor(ctx), inputSchema.parse(args));
        return { structuredContent: out, content: [{ type: "text" as const, text: JSON.stringify(out) }] };
      } catch (err) {
        const code = err instanceof V2Error ? err.code : err instanceof z.ZodError ? "bad_request" : "server_error";
        return { isError: true, structuredContent: { error: code }, content: [{ type: "text" as const, text: code }] };
      }
    });
  }
  add("align_sessions", "List your opted-in synthetic sessions.", z.strictObject({}), true, a => ({ sessions: listV3Sessions(a) }));
  add("align_send", "Propose a fixed fixture by digest and size. Cannot send text or start execution.", sendInput, false, (a, input) => {
    const b = sendInput.parse(input);
    return enqueueV3Request(a, "message", b.target_id, b.digest, b.bytes, b.idempotency_key);
  });
  add("align_dispatch_plan", "Propose a fixed review fixture; never starts a turn.", planInput, false, (a, input) => {
    const b = planInput.parse(input);
    return enqueueV3Request(a, "plan", b.target_id, b.digest, b.bytes, b.idempotency_key, b.parent_request_id);
  });
  add("align_handback", "Inspect a completed handback receipt. Only the paired device records completion.", receiptInput, true, (a, input) => {
    const r = pollV3Request(a, receiptInput.parse(input).id);
    if (r.status !== "completed") throw notFound();
    return r;
  });
  add("align_poll", "Read receipt metadata; no payload or standard MCP Tasks.", receiptInput, true, (a, input) => pollV3Request(a, receiptInput.parse(input).id));
  add("align_inbox", "Relay decisions are made in the browser; this tool never reads or mutates consent.", z.strictObject({ action: z.literal("list") }), true, a => {
    listV3Sessions(a);
    return { requests: [], consent_in_browser: true };
  });
  add("align_control", "Cancel your proposal before delivery; no process stop is implied.", cancelInput, false, (a, input) => cancelV3Request(a, cancelInput.parse(input).id));
}

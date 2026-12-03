import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { SCOPE } from "../oauth/server";
import {
  delegateFixture, delegateInput, discoverInput, inspectFixture, inspectInput,
  reviewFixture, reviewInput, stopFixture, stopInput,
} from "../v2/coordination";
import { V2Error, notFound } from "../v2/errors";
import { discoverCoordination, strictInput, type AppActor } from "../v2/grants";

/** Identity comes only from the already-validated `/api/mcp` bearer token, never a tool argument. */
function actorOf(ctx: ServerContext): AppActor {
  const info = ctx.http?.authInfo;
  const data = info?.extra;
  const ws = data?.workspaces;
  if (!info?.scopes.includes(SCOPE) || data?.kind !== "app" || typeof data.uid !== "string" || typeof data.grant !== "string" ||
    !Array.isArray(ws) || ws.length !== 1 || typeof ws[0] !== "string" || !Number.isFinite(info.expiresAt)) throw notFound();
  return { principal: data.uid, workspaceId: ws[0], oauthGrantId: data.grant, expiresAt: info.expiresAt! * 1000 };
}

export function registerCoordination(server: McpServer) {
  function add(name: string, description: string, inputSchema: z.ZodObject, readOnlyHint: boolean,
    run: (actor: AppActor, input: unknown) => Promise<Record<string, unknown>>) {
    server.registerTool(name, { description, inputSchema,
      annotations: { readOnlyHint, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (args, ctx) => {
      try {
        const out = await run(actorOf(ctx), strictInput(inputSchema, args));
        return { content: [{ type: "text" as const, text: JSON.stringify(out) }], structuredContent: out };
      } catch (e) {
        if (!(e instanceof V2Error)) throw new Error("Fixture coordination failed");
        const err = { error: e.code };
        return { isError: true, content: [{ type: "text" as const, text: e.code }], structuredContent: err };
      }
    });
  }
  add("align_coordination_discover", "List the owner-authorized fixture workstreams visible to this app.", discoverInput, true,
    async (actor) => ({ grants: await discoverCoordination(actor) }));
  add("align_coordination_delegate", "Queue the fixed fixture bound to an owner-issued grant. No prompt or command is accepted.", delegateInput, false, delegateFixture);
  add("align_coordination_inspect", "Read lifecycle metadata for a fixture task created by this app.", inspectInput, true, inspectFixture);
  add("align_coordination_review", "Decide the review for an exact fixture attempt; changes_requested queues a new attempt.", reviewInput, false, reviewFixture);
  add("align_coordination_stop", "Request a stop for the exact running fixture attempt. A request is not a confirmed stop.", stopInput, false,
    async (actor, p) => ({ command: await stopFixture(actor, p) }));
}

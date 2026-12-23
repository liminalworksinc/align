import { excerptReaders, shareExcerpt } from "@/lib/v2/excerpts";
import { deviceAuth, idParam, readJson, route } from "@/lib/v2/http";
import { needReleased } from "@/lib/v2/transfer-gate";
import { ID_RE, SESSION_KEY_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

type Params = { ws: string; key: string };

async function scope(req: Request, { ws, key }: Params) {
  const dev = await deviceAuth(req);
  return [enter(dev, idParam(ws, ID_RE)), dev, idParam(key, SESSION_KEY_RE)] as const;
}

export const GET = route<Params>(async (req, params) => {
  const args = await scope(req, params);
  // An older CLI opens a send with this read. It gets the same refusal as a grant request.
  if (new URL(req.url).searchParams.get("phase") === "dispatch") needReleased("excerpt");
  return Response.json(excerptReaders(...args), { headers: { "Cache-Control": "private, no-store" } });
});
// The switch is checked before the body is read, so refused text is never even parsed.
export const POST = route<Params>(async (req, params) => {
  const args = await scope(req, params);
  needReleased("excerpt");
  return shareExcerpt(...args, await readJson(req, 32 * 1024), req.headers.get("if-match"), req.headers.get("align-grant"));
});

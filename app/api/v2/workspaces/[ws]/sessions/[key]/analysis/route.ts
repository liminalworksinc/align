import { notFound } from "@/lib/v2/errors";
import { deleteFindings, putFinding, readFindings } from "@/lib/v2/data-sharing";
import { deviceAuth, eitherAuth, idParam, noContent, readJson, route } from "@/lib/v2/http";
import { needReleased } from "@/lib/v2/transfer-gate";
import { ID_RE, SESSION_KEY_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

type Params = { ws: string; key: string };

async function scope(req: Request, { ws, key }: Params) {
  const device = await deviceAuth(req);
  return [enter(device, idParam(ws, ID_RE)), device, idParam(key, SESSION_KEY_RE)] as const;
}

export const GET = route<Params>(async (req, { ws, key }) => {
  const p = await eitherAuth(req);
  if (p.kind !== "device") throw notFound();
  const pp = enter(p, idParam(ws, ID_RE));
  const query = new URL(req.url).searchParams;
  const session = idParam(key, SESSION_KEY_RE);
  // An older CLI opens a send with this read. It gets the same refusal as a grant request, hosted or local.
  if (query.get("phase") === "dispatch") needReleased("finding");
  return readFindings(pp, p, session, query.get("status") === "1" || query.has("phase"), query.get("epoch"));
});
export const POST = route<Params>(async (req, params) => putFinding(...(await scope(req, params)), await readJson(req, 1024), req.headers.get("align-grant")));
export const DELETE = route<Params>(async (req, params) => {
  await deleteFindings(...(await scope(req, params)), new URL(req.url).searchParams.get("before"));
  return noContent();
});

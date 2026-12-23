import { badRequest } from "@/lib/v2/errors";
import { compareVersions, newGoalVersion } from "@/lib/v2/goals";
import { idParam, readJson, route, webAuth, webWrite } from "@/lib/v2/http";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// GET ?from=<version>&to=<version> (cookie, anyone who reads the goal): both versions whole, to compare.
export const GET = route<{ ws: string; goal: string }>(async (req, params) => {
  const pp = enter(await webAuth(req), idParam(params.ws, ID_RE));
  const [from, to] = ["from", "to"].map((k) => Number(new URL(req.url).searchParams.get(k)));
  if (![from, to].every((n) => Number.isSafeInteger(n) && n > 0)) throw badRequest("from and to must be version numbers");
  return compareVersions(pp, idParam(params.goal, ID_RE), from, to);
});

// POST (cookie, the goal's owner) { version, title?, measures?, anchors?, status? }: a new immutable version.
export const POST = route<{ ws: string; goal: string }>(async (req, params) => {
  const pp = enter(await webWrite(req), idParam(params.ws, ID_RE));
  return Response.json(await newGoalVersion(pp, idParam(params.goal, ID_RE), await readJson(req, 32 * 1024)), { status: 201 });
});

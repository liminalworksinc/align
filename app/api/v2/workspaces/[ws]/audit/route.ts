import { badRequest } from "@/lib/v2/errors";
import { idParam, route, webAuth } from "@/lib/v2/http";
import { RECORD_KINDS, RECORD_PAGE, recordPage, type RecordKind } from "@/lib/v2/record";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// GET /api/v2/workspaces/:ws/audit (owners) ?order=oldest&cursor=<next>&limit=1..200&actor=<user id>|align&kind=<kind>: the
// audit rows, newest first unless asked otherwise, 200 at most, each naming its actor, what it is about (`kind`) and saying
// what they did in words (lib/v2/record.ts). `next` is the following page's cursor, null at the end; the first page also
// `holds` who and which kinds the whole record has, whatever it is narrowed to.
export const GET = route<{ ws: string }>(async (req, params) => {
  const pp = enter(await webAuth(req), idParam(params.ws, ID_RE));
  const q = new URL(req.url).searchParams;
  const whole = (k: string, max: number) => {
    const v = q.get(k);
    if (v === null) return undefined;
    if (!/^\d{1,15}$/.test(v) || Number(v) < 1 || Number(v) > max) throw badRequest(`${k} must be a whole number from 1 to ${max}`);
    return Number(v);
  };
  const [actor, kind] = [q.get("actor"), q.get("kind")];
  if (actor && actor.length > 64) throw badRequest("actor must be a person's id, or align");
  if (kind && !RECORD_KINDS.includes(kind as RecordKind)) throw badRequest(`kind must be one of ${RECORD_KINDS.join(", ")}`);
  return recordPage(pp, { oldest: q.get("order") === "oldest", cursor: whole("cursor", Number.MAX_SAFE_INTEGER), limit: whole("limit", RECORD_PAGE), actor, kind: kind as RecordKind | null });
});

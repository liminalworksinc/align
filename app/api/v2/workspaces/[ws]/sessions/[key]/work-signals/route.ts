import { setWorkSignals } from "@/lib/v2/data-sharing";
import { eitherWrite, idParam, readJson, requireRecentSignIn, route } from "@/lib/v2/http";
import { ID_RE, SESSION_KEY_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// PUT { enabled }: the session's own person turns names on (cookie, sign-in from the last 15 minutes) or off. The device
// that shares the session may only turn them off.
export const PUT = route<{ ws: string; key: string }>(async (req, { ws, key }) => {
  const p = await eitherWrite(req);
  const pp = enter(p, idParam(ws, ID_RE));
  const body = await readJson(req, 1024);
  if (p.kind === "web" && body.enabled !== false) requireRecentSignIn(p, "turn on sharing");
  return setWorkSignals(pp, p, idParam(key, SESSION_KEY_RE), body, new URL(req.url).searchParams.get("phase") === "dispatch");
});

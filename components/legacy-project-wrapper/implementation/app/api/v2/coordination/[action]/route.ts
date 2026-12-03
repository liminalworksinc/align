import { denyCoordinationTransfer, pollFixture, reportControl, reportReceipt, reportResult } from "@/lib/v2/coordination";
import { forbidden, notFound } from "@/lib/v2/errors";
import { coordinationEnabled, issueWorkstreamGrant, registerWorkstream, revokeWorkstreamGrant } from "@/lib/v2/grants";
import { sha256hex } from "@/lib/v2/ids";
import { bearerOf, deviceAuth, readJson, requireRecentSignIn, route, webWrite } from "@/lib/v2/http";

const run = route<{ action: string }>(async (req, { action }) => {
  switch (action) {
    case "export": return denyCoordinationTransfer();
    case "register":
    case "grant":
    case "revoke": {
      if (req.headers.get("origin") === null) throw forbidden("browser_required", "Use the signed-in browser to change workstream authorization");
      const owner = await webWrite(req);
      requireRecentSignIn(owner, "change Pilot 1 workstream authorization");
      const body = await readJson(req, 4096);
      if (action === "register") return registerWorkstream(owner.user.id, body);
      if (action === "grant") return issueWorkstreamGrant(owner.user.id, body);
      return revokeWorkstreamGrant(owner.user.id, body);
    }
    case "poll":
    case "receipt":
    case "result":
    case "control-progress": {
      const device = deviceAuth(req);
      const actor = { principal: device.user.id, adapterId: device.deviceId, tokenHash: sha256hex(bearerOf(req)!) };
      const body = await readJson(req, 4096);
      if (action === "poll") return pollFixture(actor, body);
      if (action === "receipt") return reportReceipt(actor, body);
      if (action === "result") return reportResult(actor, body);
      return reportControl(actor, body);
    }
    default: throw notFound();
  }
});

export async function POST(req: Request, ctx: { params: Promise<{ action: string }> }) {
  if (!coordinationEnabled()) return Response.json({ error: "not_found", message: "Not found" }, { status: 404 });
  const res = await run(req, ctx);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

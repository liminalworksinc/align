import { setDeviceSharingConsent } from "@/lib/v2/data-sharing";
import { deviceAuth, readJson, route } from "@/lib/v2/http";

export const PUT = route(async (req) => {
  const dev = await deviceAuth(req);
  return setDeviceSharingConsent(dev, await readJson(req, 1024));
});

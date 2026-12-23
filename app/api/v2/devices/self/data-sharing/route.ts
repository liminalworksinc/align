import { deviceSharingChoices, setDeviceSharingConsent } from "@/lib/v2/data-sharing";
import { deviceAuth, readJson, route } from "@/lib/v2/http";

// GET (Bearer): what this device's person has turned on for it in the browser.
export const GET = route(async (req) =>
  Response.json(deviceSharingChoices((await deviceAuth(req)).deviceId), { headers: { "Cache-Control": "private, no-store" } }));

// PUT (Bearer): turn a kind of sharing off. Turning one on is refused here: only a person can, in the browser.
export const PUT = route(async (req) => {
  const dev = await deviceAuth(req);
  return setDeviceSharingConsent(dev, await readJson(req, 1024));
});

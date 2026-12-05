import { z } from "zod";
import { badRequest, forbidden } from "./errors";
import { readJson, requireRecentSignIn, webWrite } from "./http";
import { needRelay } from "./v3-relay";
export const identifier = z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const bytes = z.number().int().min(1).max(4096);
export const kind = z.enum(["message","plan"]);
export async function input<T>(req:Request,schema:z.ZodType<T>):Promise<T> {
  const parsed=schema.safeParse(await readJson(req,4096));
  if (!parsed.success) throw badRequest("Invalid relay fields");
  return parsed.data;
}
export async function consentWriter(req:Request) {
  needRelay();
  if (req.headers.get("origin")===null) throw forbidden("browser_required","Use a signed-in browser.");
  const p=await webWrite(req); requireRecentSignIn(p,"authorize a relay action"); return p;
}
export const noStore = (data:unknown) => Response.json(data,{headers:{"Cache-Control":"no-store"}});

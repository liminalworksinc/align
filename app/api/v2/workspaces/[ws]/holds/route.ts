import { idParam, route, webAuth } from "@/lib/v2/http";
import { listHolds } from "@/lib/v2/requests";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

// GET (cookie): the goals on hold I can read and how far each hold got (the banners on the Goals and Agents pages), and
// the goals I may put on hold that have an agent on them now.
export const GET = route<{ ws: string }>(async (req, params) => listHolds(enter(await webAuth(req), idParam(params.ws, ID_RE))));

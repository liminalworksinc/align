/** A v2 error: `{ "error": "<code>", "message": "<human text>" }` with this HTTP status (docs/v2/WIRE.md), plus any
 *  `extra` fields a route documents (such as `server_time` on `clock_skew`). */
export class V2Error extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message ?? code);
  }
}

/** An error for non-/api/v2 JSON routes (OAuth consent and registration): `{ "error": "<message>", "code"?: "<code>" }`. */
export class HttpError extends Error {
  /** `code` is sent in the JSON body only when set, so every existing error body stays exactly as it was. */
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

export const notFound = () => new V2Error(404, "not_found", "Not found");
export const badRequest = (message: string, code = "bad_request") => new V2Error(400, code, message);
export const forbidden = (code: string, message: string) => new V2Error(403, code, message);
export const conflict = (code: string, message: string) => new V2Error(409, code, message);

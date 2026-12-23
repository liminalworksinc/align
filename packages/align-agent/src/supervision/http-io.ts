import type http from "node:http";

export const MAX_BODY = 4 * 1024 * 1024;

/**
 * Headers on every reply of the browser listener (ui/server.ts): never cached, never sniffed, no referrer, and the
 * page and its replies stay with their own origin (pr6.md 2.3).
 */
export const UI_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
});

/**
 * A JSON reply. `extra` headers are added after the three this always sends (and may replace them); without it the
 * reply's bytes are what they always were.
 */
export function sendJson(res: http.ServerResponse, status: number, body: unknown, extra?: Readonly<Record<string, string>>): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data), "cache-control": "no-store", ...(extra ?? {}) });
  res.end(data);
}

/** An HTML page with its Content-Security-Policy, UI_HEADERS, and x-frame-options DENY (it is never shown in a frame). */
export function sendHtml(res: http.ServerResponse, status: number, html: string, csp: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    ...UI_HEADERS,
    "content-security-policy": csp,
    "x-frame-options": "DENY",
  });
  res.end(html);
}

export async function readBody(req: http.IncomingMessage, max = MAX_BODY): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > max) {
      req.resume();
      throw Object.assign(new Error("request body too large"), { status: 413 });
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

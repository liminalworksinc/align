import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { tmpHome } from "./helpers.ts";

function get(port: number, p: string, host = `127.0.0.1:${port}`): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, headers: { host } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("align-d serves /health on loopback, owns the db, and rejects foreign Host headers", async () => {
  const home = path.join(tmpHome(), ".align");
  const d = await startDaemon({ home, port: 0 });
  try {
    const h = await get(d.port, "/health");
    assert.equal(h.status, 200);
    assert.equal(h.body.ok, true);
    assert.equal(h.body.journal_mode, "wal");
    assert.equal(fs.readFileSync(path.join(home, "align-d.pid"), "utf8").trim(), String(process.pid));
    assert.equal(fs.statSync(home).mode & 0o777, 0o700);
    assert.equal((await get(d.port, "/health", "evil.example:80")).status, 403);
    assert.equal((await get(d.port, "/nope")).status, 404);
  } finally {
    await d.close();
  }
  assert.ok(!fs.existsSync(path.join(home, "align-d.pid")));
});

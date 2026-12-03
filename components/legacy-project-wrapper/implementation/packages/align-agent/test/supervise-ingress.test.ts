import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { startDaemon } from "../src/supervision/daemon.ts";

function status(url: string, method = "GET", headers: Record<string, string> = {}, body?: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false }, (res) => {
      res.resume().on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("opt-in provider and trace ingress is isolated, streams usage, and deduplicates retries", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync("/tmp/align-ingress-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const local = path.join(home, "local");
  const listener = net.createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  const forwarded: { path?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const eventStream = [
    'data: {"id":"fixture-chat","model":"gpt-4o","choices":[],"usage":{"prompt_tokens":15,"completion_tokens":2}}\n\n',
    "data: [DONE]\n\n",
  ].join("");
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    forwarded.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
    if (req.url === "/v1/redirect") {
      res.writeHead(307, { location: "/v1/forbidden-follow" }).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(eventStream.slice(0, 24));
    res.end(eventStream.slice(24));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => {
    upstream.closeAllConnections();
    upstream.close(() => resolve());
  }));
  const env = {
    ...process.env, HOME: home, ALIGN_HOME: path.join(home, "workspace"), ALIGN_SUPERVISION_HOME: local,
    ALIGN_INGRESS_PORT: String(port), ALIGN_UPSTREAM_OPENAI: upstreamUrl,
    CLAUDE_CONFIG_DIR: path.join(home, "claude"), CODEX_HOME: path.join(home, "codex"), XDG_CONFIG_HOME: path.join(home, "config"),
  };
  const opts = { home: local, env, workers: false, privateSocket: true };
  const run = (...args: string[]) => execFileSync(process.execPath, ["dist/cli.js", "supervise", ...args], { env, encoding: "utf8", stdio: "pipe" });
  const off = await startDaemon(opts);
  assert.equal(off.ingressPort, undefined);
  await off.close();
  assert.throws(() => run("ingress-url", "otlp"), /Start the supervisor/);
  assert.match(run("install", "--proxy", "--otlp"), /align supervise up --proxy --otlp/);
  const installation = JSON.parse(fs.readFileSync(path.join(local, "supervise-install.json"), "utf8"));
  const service = fs.readFileSync(installation.service.file, "utf8");
  assert.match(service, /--proxy/);
  assert.match(service, /--otlp/);
  assert.ok(!service.includes(upstreamUrl));
  const overrides = path.join(local, "ingress-overrides.json");
  assert.equal(fs.statSync(overrides).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(overrides, "utf8")).ALIGN_UPSTREAM_OPENAI, upstreamUrl);
  assert.equal(fs.existsSync(path.join(local, "ingress.json")), false);

  const runtimeEnv = { ...env };
  delete runtimeEnv.ALIGN_INGRESS_PORT;
  delete runtimeEnv.ALIGN_UPSTREAM_OPENAI;
  const daemon = await startDaemon({ ...opts, env: runtimeEnv, ingress: { proxy: true, otlp: true } });
  let proxy = "";
  let traces = "";
  try {
    assert.equal(daemon.ingressPort, port);
    proxy = run("ingress-url", "openai").trim() + "/v1/chat/completions";
    traces = run("ingress-url", "otlp").trim();
    const settings = path.join(local, "ingress.json");
    const token = JSON.parse(fs.readFileSync(settings, "utf8")).token as string;
    assert.equal(fs.statSync(settings).mode & 0o777, 0o600);
    const post = (url: string, body: string | Buffer, extra: Record<string, string> = {}) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json", ...extra }, body });
    assert.equal((await post(`http://127.0.0.1:${port}/proxy/openai/v1/chat/completions`, "{}")).status, 404);
    assert.equal((await post(proxy, "{}", { origin: "https://synthetic.invalid" })).status, 404);
    assert.equal(await status(proxy, "POST", { host: "not-loopback.invalid" }, "{}"), 404);
    assert.equal((await post(`http://127.0.0.1:${port}/${token}/mcp`, "{}")).status, 404);
    assert.equal(forwarded.length, 0);

    const request = JSON.stringify({ model: "gpt-4o", stream: true, messages: [{ role: "system", content: "Synthetic private system note." }] });
    const result = await post(proxy + "?synthetic=1", request, {
      authorization: "Bearer fixture-provider-credential", "x-align-session": "proxy-fixture", cookie: "fixture-cookie=private", "x-forwarded-host": "fixture",
    });
    assert.equal(result.status, 200);
    assert.equal(await result.text(), eventStream);
    assert.equal(forwarded[0].path, "/v1/chat/completions?synthetic=1");
    assert.equal(forwarded[0].body, request);
    assert.equal(forwarded[0].headers.authorization, "Bearer fixture-provider-credential");
    assert.equal(forwarded[0].headers.cookie, undefined);
    assert.equal(forwarded[0].headers["x-align-session"], undefined);
    assert.equal(forwarded[0].headers["x-forwarded-host"], undefined);
    assert.ok(!JSON.stringify(forwarded).includes(token));
    const spend = daemon.ctx.db.prepare("SELECT input_tokens, output_tokens FROM spend_events WHERE session_id = ?").get("proxy-fixture");
    assert.deepEqual({ ...spend }, { input_tokens: 15, output_tokens: 2 });
    assert.equal(daemon.ctx.db.prepare("SELECT content FROM steering_blobs").get().content, "Synthetic private system note.");
    const redirects = await post(proxy.replace("/chat/completions", "/redirect"), request);
    assert.equal(redirects.status, 502);
    assert.equal(forwarded.length, 2);

    const attr = (key: string, value: string | number) => ({ key, value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value } });
    const body = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{
      traceId: "fixture-trace", spanId: "fixture-span",
      attributes: [
        attr("gen_ai.conversation.id", "otlp-fixture"), attr("gen_ai.tool.name", "Read"),
        attr("gen_ai.tool.call.arguments", JSON.stringify({ file_path: "/synthetic/trace.txt" })),
        attr("gen_ai.response.model", "gpt-4o"), attr("gen_ai.usage.input_tokens", 101), attr("gen_ai.usage.output_tokens", 12),
      ],
    }] }] }] });
    assert.equal((await post(traces, "{}", { "content-type": "application/x-protobuf" })).status, 415);
    assert.equal((await post(traces, "{broken")).status, 400);
    assert.equal((await post(traces, gzipSync(Buffer.alloc(5 * 1024 * 1024, 32)), { "content-encoding": "gzip" })).status, 413);
    const accepted = await post(traces, gzipSync(body), { "content-encoding": "gzip" });
    assert.deepEqual((await accepted.json()).accepted, { spans: 1, exec_events: 1, spend_rows: 1 });
    const duplicate = await post(traces, body);
    assert.deepEqual((await duplicate.json()).accepted, { spans: 1, exec_events: 0, spend_rows: 0 });
    assert.equal(daemon.ctx.db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE session_id = ?").get("otlp-fixture").n, 1);
  } finally {
    await daemon.close();
  }
  const traceOnly = await startDaemon({ ...opts, ingress: { proxy: false, otlp: true } });
  try {
    assert.equal(run("ingress-url", "otlp").trim(), traces);
    assert.equal(await status(proxy), 404);
    assert.equal(await status(traces, "POST", { "content-type": "application/json" }, "{}"), 200);
  } finally {
    await traceOnly.close();
  }
  run("uninstall");
  assert.equal(fs.existsSync(overrides), false);
});

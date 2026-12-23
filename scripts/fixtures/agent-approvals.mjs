// Approvals between two people, with the real CLI, a software key and a real server (part of scripts/test-agent-live.mjs).
//
// Each person has a home of their own and answers in a pseudo-terminal, as a person on Linux or over SSH does: they
// read the approval, type the code it shows and unlock the key with their passphrase. What they sign goes to the real
// server, so the CLI and the server must agree on every field of it.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PASSPHRASE = "synthetic approval passphrase";
const PROMPT = /Type '(always|once) ([A-Z0-9]{3}-[A-Z0-9]{3})' to approve, or 'cancel': $/;

/** A model endpoint on this computer: `align on` checks that one answers. */
function modelServer() {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const body = JSON.stringify({
        id: "r1", object: "chat.completion", model: "local-test",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/**
 * @param {{ base: string, cli: string, call: Function, check: Function, signUp: Function, read: (sql: string, ...args: unknown[]) => any[], tmpRoot: string }} live
 */
export async function approvalChecks({ base, cli, call, check, signUp, read, tmpRoot }) {
  const model = await modelServer();
  const started = [];
  // A Mac asks for Touch ID in a window. Here every approval is the software key's, so the CLI is told it runs on Linux.
  const linux = path.join(tmpRoot, "as-linux.mjs");
  writeFileSync(linux, 'Object.defineProperty(process, "platform", { value: "linux", configurable: true });\n');

  /** A person: a home, the CLI in it, and what they do at its terminal. */
  function personAt(user) {
    // The background service listens on a socket in this folder, and a socket's path has a limit.
    const local = mkdtempSync("/tmp/align-live-approve-");
    const home = path.join(tmpRoot, `home-${user.id}`);
    mkdirSync(home, { recursive: true });
    const env = {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, TERM: "xterm", ALIGN_SERVER: base, ALIGN_SUPERVISION_HOME: local,
      ALIGN_NO_BROWSER: "1", ALIGN_NO_AUTOSTART: "1", ALIGN_ALLOW_UNSUPPORTED_NODE: "1", NODE_OPTIONS: `--import=${pathToFileURL(linux).href}`,
    };
    /** Run a command in a pseudo-terminal. `answer` is always or once, typed with the code each approval shows. */
    function run(args, { answer = "once" } = {}) {
      const command = [process.execPath, cli, ...args];
      const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
      // The command goes in as arguments, never as text of the shell's own script.
      const [inner, words] = process.platform === "darwin" ? ['script -q /dev/null "$@"', command] : ['script -qec "$1" /dev/null', [command.map(quote).join(" ")]];
      const child = spawn("sh", ["-c", `cat | { ${inner}; echo "EXIT $?"; }`, "sh", ...words], { env, cwd: home, stdio: ["pipe", "pipe", "pipe"], detached: true });
      let screen = "", seen = 0;
      const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, 90_000);
      child.stderr.on("data", (d) => (screen += d));
      child.stdout.on("data", (d) => {
        screen += d;
        const fresh = screen.slice(seen), prompt = PROMPT.exec(fresh);
        if (prompt) {
          seen = screen.length;
          child.stdin.write(`${answer} ${prompt[2]}\n`);
        } else if (/passphrase[^\n]*: $/i.test(fresh)) {
          seen = screen.length;
          child.stdin.write(`${PASSPHRASE}\n`);
        }
        if (/(?:^|\n)EXIT -?\d+\n$/.test(screen)) child.stdin.end();
      });
      return new Promise((resolve) => child.on("close", () => {
        clearTimeout(timer);
        const text = screen.replaceAll("\r", "");
        const code = /(?:^|\n)EXIT (-?\d+)\n$/.exec(text);
        resolve({ code: code ? Number(code[1]) : null, text: text.replace(/(?:^|\n)EXIT -?\d+\n$/, "") });
      }));
    }
    return {
      user, home, local, run,
      /** `align login`, approved in the browser. */
      async signIn(workspace) {
        const child = spawn(process.execPath, [cli, "login", "--name", `${user.name}'s laptop`], { env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (out += d));
        const done = new Promise((r) => child.on("close", r));
        let code = "";
        for (let i = 0; i < 100 && !code; i++) { code = /enter the code (\S+)/.exec(out)?.[1] ?? ""; if (!code) await sleep(100); }
        await call("POST", "/api/v2/device/approve", { cookie: user.cookie, body: { user_code: code, workspace_ids: [workspace] } });
        const ended = await Promise.race([done, sleep(60_000).then(() => { child.kill(); return "timeout"; })]);
        return { code: ended, text: out };
      },
      /** `align on` in the terminal, and the new approval key confirmed in the browser. */
      async turnOn() {
        const on = await run(["on", "--allow-software-key", "--no-docker", "--provider", "openai-compatible", "--base-url", `http://127.0.0.1:${model.address().port}/v1`, "--model", "local-test"], { answer: "always" });
        const code = /confirm the code ([A-Za-z-]+)/.exec(on.text)?.[1];
        const confirmed = code ? await call("POST", "/api/v2/v3/relay/approval-key/confirm", { cookie: user.cookie, headers: { origin: base }, body: { code } }) : null;
        return { code: on.code, text: on.text, confirmed: confirmed?.status };
      },
      token: () => JSON.parse(readFileSync(path.join(home, ".align", "credentials.json"), "utf8")).access_token,
      /** The background service, which takes in what others send. */
      async serve() {
        const child = spawn(process.execPath, [cli, "supervise", "up", "--no-mission-control"], { env, cwd: home, stdio: "ignore" });
        started.push(child);
        for (let i = 0; i < 150 && !existsSync(path.join(local, "supervise.sock")); i++) await sleep(100);
      },
      close: () => rmSync(local, { recursive: true, force: true }),
    };
  }

  const people = [];
  try {
    const annUser = await signUp("Ann Sender", "ann.sender@live.example.test");
    const boUser = await signUp("Bo Receiver", "bo.receiver@live.example.test");
    const ws = (await call("POST", "/api/v2/workspaces", { cookie: annUser.cookie, body: { name: "Harbor" } })).json?.id;
    const invite = (await call("POST", `/api/v2/workspaces/${ws}/invites`, { cookie: annUser.cookie, body: { email: boUser.email, role: "member" } })).json?.token;
    await call("POST", `/api/v2/invites/${invite}/accept`, { cookie: boUser.cookie, body: {} });
    const ann = personAt(annUser), bo = personAt(boUser);
    people.push(ann, bo);
    const ready = [];
    for (const p of people) ready.push(await p.signIn(ws), await p.turnOn());
    check("approvals: two people sign in, turn Align on with a software key in a terminal and confirm it in the browser",
      ready.every((r) => r.code === 0) && ready[1].confirmed === 200 && ready[3].confirmed === 200, JSON.stringify(ready).slice(0, 3000));

    // ---- a link by email address, for a member and for someone new ----
    const links = () => read("SELECT i.email, h.action, h.summary, h.payload_digest FROM v3_handoff_invites h JOIN v2_invites i ON i.id = h.invite_id WHERE h.ws_id = ? ORDER BY h.created_at", ws);
    const message = await ann.run(["ask", boUser.email, "--message", "Can you look at the signup form?"]);
    check("approvals: `align ask --message` is approved in the terminal and the server takes the signature",
      message.code === 0 && /Share: +http/.test(message.text) && links().some((l) => l.email === boUser.email && l.action === "message"), message.text);
    writeFileSync(path.join(ann.home, "parser.ts"), Array.from({ length: 60 }, (_, i) => `export const line${i} = ${i};\n`).join(""));
    const review = await ann.run(["ask", boUser.email, "Please review the parser", "--files", "parser.ts"]);
    check("approvals: `align ask` for a review names its size and its files before the question, and the server takes the signature",
      review.code === 0 && /\n\| Allow once sends this one request only: a review request of \d+ bytes[^]*\n\| Files in it \(1\): parser\.ts\.\n[^]*\nType 'v' to view exact content/.test(review.text)
        && !/line59/.test(review.text) && /Share: +http/.test(review.text) && links().some((l) => l.email === boUser.email && l.action === "review"), review.text);
    const stranger = await ann.run(["ask", "cy.new@live.example.test", "--message", "Welcome to the project"]);
    check("approvals: a link for someone who is not in the workspace is approved in the terminal and the server takes the signature",
      stranger.code === 0 && links().some((l) => l.email === "cy.new@live.example.test"), stranger.text);

    // ---- how a link ends: taken back by the person who made it, or declined by the person it was for ----
    const idOf = (made) => /align withdraw (\S+)/.exec(made.text)?.[1] ?? "none";
    const tokenOf = (made) => /\/app\/h\/([A-Za-z0-9_-]{43})/.exec(made.text)?.[1] ?? "none";
    const answer = (made, body) => call("POST", `/api/v2/v3/relay/handoff-invites/${tokenOf(made)}`, { cookie: boUser.cookie, headers: { origin: base }, body });
    const taken = await ann.run(["withdraw", idOf(stranger)]);
    const page = await call("GET", `/api/v2/v3/relay/handoff-invites/${tokenOf(stranger)}`);
    check("approvals: `align withdraw` ends a link nobody has opened, and its page says so",
      taken.code === 0 && /The link no longer works\./.test(taken.text) && page.status === 404 && !links().some((l) => l.email === "cy.new@live.example.test"),
      `${taken.code} ${taken.text} ${page.status} ${page.text}`);
    const declined = await answer(review, { decision: "decline" });
    await ann.serve();
    let sent = { code: 1, text: "" };
    for (let i = 0; i < 40 && !/They declined the request\./.test(sent.text); i++) { sent = await ann.run(["inbox"]); await sleep(250); }
    check("approvals: the person who sent a link reads in `align inbox` that it was declined",
      declined.status === 200 && sent.text.split("\n").some((l) => l.includes(idOf(review)) && /They declined the request\./.test(l)),
      `${declined.status} ${declined.text} ${sent.text}`);

    // ---- a request that waits for the other person, answered with `align approve` ----
    await call("POST", "/api/v2/v3/relay/rules", { cookie: annUser.cookie, headers: { origin: base }, body: { workspace_id: ws, person_id: boUser.id, direction: "send", actions: ["message"], draft_branch: false } });
    const words = "Synthetic request: rename the helper.";
    const proposed = await call("POST", "/api/v2/v3/relay/requests", { bearer: ann.token(), body: {
      workspace_id: ws, correlation_id: "rq_live_approval_1", recipient_id: boUser.id, action: "message", expires_at: Date.now() + 3_600_000,
      digest: createHash("sha256").update(words).digest("hex"), bytes: Buffer.byteLength(words), summary: "Rename a helper",
    } });
    await bo.serve();
    let inbox = { code: 1, text: "" };
    for (let i = 0; i < 40 && !inbox.text.includes(proposed.json?.id ?? "none"); i++) { inbox = await bo.run(["inbox"]); await sleep(250); }
    const approved = await bo.run(["approve", proposed.json?.id ?? "none"]);
    const state = read("SELECT state, recipient_authority FROM v3_handoffs WHERE id = ?", proposed.json?.id ?? "")[0];
    check("approvals: `align approve` of a received request is signed in the terminal and the server accepts the request",
      proposed.status === 200 && approved.code === 0 && state?.state === "accepted" && state.recipient_authority === "device",
      `${proposed.status} ${proposed.text.slice(0, 300)} ${inbox.text} ${approved.code} ${approved.text} ${JSON.stringify(state)}`);
  } finally {
    for (const child of started) {
      const gone = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await Promise.race([gone, sleep(5_000).then(() => child.kill("SIGKILL"))]);
    }
    for (const p of people) p.close();
    model.close();
    model.closeAllConnections?.();
  }
}

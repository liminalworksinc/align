// `align brief [--window 2h|24h|7d|30d] [--group-by project|workstream|repo|harness] [--json]`: asks the running align-d for
// align_brief over MCP and prints it for a human: attention first, then one block per workstream led by its narrative.
import http from "node:http";
import { readRecord, alignHomeFor } from "./install/install.ts";
import { DEFAULT_PORT } from "./version.ts";
import { requestOptions, type Endpoint } from "./endpoint.ts";
import type { BriefInput } from "./engine/brief.ts";
import { harnessLabel } from "./engine/mailbox.ts";
import { ago, stallText } from "./engine/status.ts";
import { ingestNote } from "./workers/tailer-health.ts";
import { stripUnsafeText } from "./engine/text-checks.ts";
import { openEnvelope } from "./untrusted.ts";

/** A request the service failed: what it says about its ledger (db/ledger-fault.ts), else only the status. */
function failed(status: number, body: string): Error {
  let said: unknown;
  try {
    said = JSON.parse(body)?.error;
  } catch {
    /* not JSON */
  }
  return new Error(typeof said === "string" && said.startsWith("Align") ? said : `Align's background service answered HTTP ${status}.`);
}

function post(port: Endpoint, body: unknown, sid: string | null): Promise<{ sid: string | null; result: unknown }> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const r = http.request(
      { ...requestOptions(port), path: "/mcp", method: "POST", timeout: 15_000, headers: { "content-type": "application/json", "content-length": data.length, ...(sid ? { "mcp-session-id": sid } : {}) } },
      (res) => {
        let t = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (t += c));
        res.on("error", reject);
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) return reject(failed(status, t));
          let reply: { result?: unknown; error?: { message?: unknown } } | null;
          try {
            reply = JSON.parse(t);
          } catch {
            return reject(new Error("Supervisor returned an invalid JSON response."));
          }
          if (reply?.error) {
            const message = reply.error.message;
            return reject(new Error(typeof message === "string" && message ? message : "Supervisor rejected the request."));
          }
          if (reply?.result === undefined) return reject(new Error("Supervisor returned no result."));
          const session = res.headers["mcp-session-id"];
          resolve({ sid: typeof session === "string" ? session : sid, result: reply.result });
        });
      },
    );
    r.on("timeout", () => r.destroy(new Error("Align's background service did not answer in time.")));
    r.on("error", reject);
    r.end(data);
  });
}

function closeSession(port: Endpoint, sid: string): Promise<void> {
  return new Promise((resolve) => {
    const r = http.request({ ...requestOptions(port), path: "/mcp", method: "DELETE", timeout: 15_000, headers: { "mcp-session-id": sid } }, (res) => res.resume());
    r.once("close", () => resolve());
    r.on("error", () => resolve());
    r.on("timeout", () => r.destroy());
    r.end();
  });
}

/** Call one supervisor tool on the running align-d (as MCP client "align-cli") and return its parsed JSON result. */
export async function callAlignTool(port: Endpoint, name: string, args: Record<string, unknown>): Promise<any> {
  const init = await post(port, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "align-cli", version: "1" } } }, null);
  const sid = init.sid;
  if (!sid) throw new Error("Supervisor did not open an MCP session.");
  const res = await post(port, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, sid)
    .finally(() => closeSession(port, sid));
  const result = res.result as { content?: { text?: unknown }[]; isError?: boolean } | null;
  const text = result?.content?.[0]?.text;
  if (typeof text !== "string") throw new Error("Supervisor returned no tool output.");
  let payload: any;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { message: text };
  }
  if (result?.isError) throw new Error(payload.message ?? payload.error ?? JSON.stringify(payload));
  return payload;
}

export const fetchBrief = (port: Endpoint, args: Record<string, unknown>): Promise<any> => callAlignTool(port, "align_brief", args);

export const cliPort = (env: NodeJS.ProcessEnv): number => Number(env.ALIGN_PORT) || readRecord(alignHomeFor(env))?.port || DEFAULT_PORT;

/**
 * Text out of an <untrusted-text> envelope, for display to a human: one line, with terminal codes and characters that
 * hide or reorder text removed, so a prompt or a commit message cannot add a line to the brief or act on the terminal.
 */
export const plain = (v: unknown): string => stripUnsafeText(openEnvelope(String(v ?? "")) ?? String(v ?? ""), false);

const money = (n: number) => `$${n.toFixed(2)}`;
const short = (s: string, n: number) => (s.length > n ? s.slice(0, n - 3) + "..." : s);
const hhmm = (isoTs: string) => new Date(isoTs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const dayTime = (isoTs: string) => new Date(isoTs).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const sameDay = (a: string, b: string) => new Date(a).toDateString() === new Date(b).toDateString();

/**
 * The words for a session whose provider refuses it (detectors.ts quotaOrOverload): the same words the failover
 * notice uses, with the reset time in local time when the log gave one that is still ahead.
 */
function providerLine(d: any, now: number): string {
  const app = typeof d.harness === "string" && d.harness ? harnessLabel(d.harness) : "The coding app";
  if (d.reason !== "usage_limit") return `${app} keeps failing with provider errors (${Number(d.failures) || 2} in the last 10m)`;
  const at = typeof d.resets_at === "string" ? Date.parse(d.resets_at) : Number.NaN;
  if (!Number.isFinite(at) || at <= now) return `${app} reached its usage limit`;
  const day = new Date(at).toDateString() === new Date(now).toDateString() ? "" : ` on ${new Date(at).toLocaleDateString([], { month: "short", day: "numeric" })}`;
  return `${app} reached its usage limit, resets at ${hhmm(d.resets_at)}${day}`;
}

function attentionLine(a: any, now: number): string {
  const who = plain(a.session_id ?? (a.sessions ? a.sessions.map(plain).join(" + ") : ""));
  const d = a.detail ?? {};
  const what =
    a.type === "waiting_for_input" && d.question == null ? `${d.name ? `${short(plain(d.name), 40)}: ` : ""}${d.reason ? `usage or rate limit (${short(plain(d.reason), 70)})` : "blocked, reason not stated"}` :
    a.type === "waiting_for_input" ? `${d.name ? `${short(plain(d.name), 40)}: ` : ""}"${short(plain(d.question), 90)}"${d.options?.length ? ` [${d.options.map(plain).join(" / ")}]` : ""}${d.quiet_days ? ` (session silent for ${d.quiet_days} days)` : ""}` :
    a.type === "spin_loop" ? plain(d.reason) :
    a.type === "file_collision" ? `${plain(d.file)} edited by ${d.edits ?? 2}+ edits from ${a.sessions?.length ?? 2} sessions` :
    a.type === "guardrail_violation" ? `${d.label ? plain(d.label) : d.rule_type} (${d.hits} hits, ${d.blocked} blocked)` :
    a.type === "steering_drift" ? `rules changed on disk: ${(d.changed ?? []).map((c: any) => plain(c.label)).join(", ")}` :
    a.type === "stalled_session" ? plain(stallText(d)) :
    a.type === "promote_to_asset" ? `${d.steers_7d} steers in 7d${d.project_id ? ` to ${d.project_id}` : ""}: ${d.hint}` :
    a.type === "spend_spike" ? (d.reason === "session_30m_over_threshold" ? `${money(d.peak_30m_usd)} in 30m` : `span ${money(d.cost_usd)} vs median ${money(d.median_usd)}`) :
    a.type === "quota_or_overload" ? providerLine(d, now) :
    JSON.stringify(d);
  return `  ${a.severity === "high" ? "HIGH" : a.severity === "medium" ? "med " : "low "}  ${a.type.padEnd(19)} ${short(who, 24).padEnd(24)} ${what}`;
}

export function renderBrief(b: any): string {
  const out: string[] = [];
  const s = b.summary;
  out.push(`Align brief, ${b.window.label === "custom" ? "custom window" : `last ${b.window.label}`} (${dayTime(b.window.from)} to ${sameDay(b.window.from, b.window.to) ? hhmm(b.window.to) : dayTime(b.window.to)})`);
  if (s) {
    const sp = s.spend;
    out.push(
      `${s.sessions.total} sessions (${s.sessions.live} live), ${s.exec_events} exec events, ${s.exec_spans} work spans. ` +
        `${s.sessions.waiting_for_input ? `${s.sessions.waiting_for_input} waiting on you. ` : ""}${s.sessions.unanswered_quiet ? `${s.sessions.unanswered_quiet} older unanswered from sessions silent for 3 days or more. ` : ""}${s.sessions.blocked_limited ? `${s.sessions.blocked_limited} held by a usage or rate limit. ` : ""}${s.sessions.blocked_unstated ? `${s.sessions.blocked_unstated} blocked without a stated reason. ` : ""}` +
        `Spend ${money(sp.estimated_usd)} estimated${sp.metered_usd ? ` + ${money(sp.metered_usd)} metered` : ""}` +
        `${sp.unpriced_requests ? `, ${sp.unpriced_requests} requests unpriced${sp.unpriced_models?.length ? ` (${sp.unpriced_models.map((m: any) => `${short(plain(m.model), 60)} ${m.requests}`).join(", ")})` : ""}` : ""}${sp.checkpoint_requests ? `, ${sp.checkpoint_requests} Antigravity checkpoints (no model name, not priced)` : ""}. Waste ${money(s.waste_usd)}${s.waste_unpriced_spans ? " (lower bound)" : ""}.`,
    );
  }
  const d = b.since_last_brief;
  if (d) {
    out.push("", `Since your last brief (${dayTime(d.since)})`);
    for (const c of d.commits ?? []) out.push(`  committed  ${plain(c.workstream_id)} ${c.sha.slice(0, 7)} "${short(plain(c.subject), 70)}"`);
    for (const p of d.now_passing ?? []) out.push(`  passing    ${plain(p.workstream_id)}${p.outcome_tail ? ` "${short(plain(p.outcome_tail), 70)}"` : ""}`);
    for (const p of d.now_failing ?? []) out.push(`  failing    ${plain(p.workstream_id)}${p.outcome_tail ? ` "${short(plain(p.outcome_tail), 70)}"` : ""}`);
    for (const p of d.went_idle ?? []) out.push(`  idle       ${plain(p.workstream_id)} (${plain(p.session_id).slice(0, 8)})`);
    for (const m of d.steers_delivered ?? []) out.push(`  delivered  ${m.message_id} via ${m.delivery_channel ?? "?"}`);
  }
  if (b.attention) {
    out.push("", b.attention.length ? "Needs attention" : "Needs attention: nothing");
    const now = Date.parse(b.generated_at ?? b.window.to);
    for (const a of b.attention) out.push(attentionLine(a, Number.isFinite(now) ? now : Date.now()));
    if (b.attention_more) out.push(`  (+ ${Object.entries(b.attention_more).map(([k, v]) => `${v} more ${k}`).join(", ")})`);
  }
  if (b.workstreams) {
    out.push("", b.workstreams.length ? `${b.group_by === "project" ? "Projects" : `Workstreams (by ${b.group_by})`}` : "Nothing active in this window");
    for (const w of b.workstreams) {
      out.push(`  ${w.label ? `${plain(w.label)} (${plain(w.id)})` : plain(w.id)}  [${plain(w.verification_state).replace(/_/g, " ")}]  ${plain(w.projection)}`.trimEnd());
      out.push(`    ${plain(w.narrative)}`);
      if (w.session_goal) out.push(`    Task: "${short(plain(w.session_goal), 160)}"`);
      if (w.latest_pivot) out.push(`    Now: "${short(plain(w.latest_pivot), 160)}"${w.pivot_at ? ` (${ago(Date.parse(w.pivot_at), Date.parse(b.generated_at))})` : ""}`);
      if (w.top_edited_files?.length) out.push(`    Files: ${w.top_edited_files.map((f: any) => `${plain(f.path).split("/").slice(-2).join("/")} x${f.edits}`).join(", ")}`);
    }
    if (b.workstreams_more) out.push(`  (+ ${b.workstreams_more} more)`);
    if (b.unclassified_workstreams?.length) out.push(`  Not yet in a project: ${b.unclassified_workstreams.map(plain).join(", ")} (align supervise project assign <workstream> <project>)`);
  }
  if (b.pending_deliveries?.length) out.push("", `Pending steering: ${b.pending_deliveries.length} message(s) not yet delivered`);
  return out.join("\n");
}

function health(port: Endpoint): Promise<any> {
  return new Promise((resolve) => {
    const r = http.request({ ...requestOptions(port), path: "/health", timeout: 3000 }, (res) => {
      let t = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (t += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(t));
        } catch {
          resolve(null);
        }
      });
    });
    r.on("error", () => resolve(null));
    r.on("timeout", () => r.destroy());
    r.end();
  });
}

/** What this brief is missing because logs were not read: reading stopped, a folder is stuck, or history still loads. */
export function backfillNote(b: any, h: any, now = Date.now()): string | null {
  return h ? ingestNote(h.tailer, Date.parse(b.window.from), now) : null;
}

/**
 * The brief read from the ledger file, without what changed since the last one: a service whose disk is full fails to
 * give one, because it saves when a brief was read. Null when the file cannot be read either.
 */
async function briefFromFile(home: string, args: BriefInput): Promise<any> {
  const [{ openDbReadOnly }, { brief }, { layout }] = await Promise.all([import("./db/open.ts"), import("./engine/brief.ts"), import("./paths.ts")]);
  let db: ReturnType<typeof openDbReadOnly> = null;
  try {
    db = openDbReadOnly(layout(home).db);
    return db && brief(db, { ...args, include: ["summary", "attention", "workstreams", "steering_changes", "pending_deliveries"] });
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export async function briefCommand(argv: string[], env: NodeJS.ProcessEnv = process.env, endpoint?: Endpoint): Promise<number> {
  const opt = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const window = opt("--window") ?? "24h";
  const group_by = opt("--group-by");
  const port = endpoint ?? cliPort(env);
  const args = { window, ...(group_by ? { group_by } : {}) } as BriefInput & Record<string, unknown>;
  let failure: unknown;
  let b = await fetchBrief(port, args).catch((err) => void (failure = err));
  const h = await health(port);
  if (!b && typeof h?.ledger === "string") b = await briefFromFile(alignHomeFor(env), args);
  if (!b) {
    process.stderr.write(`align: ${(await import("./ui/tui.ts")).clientErrorText(failure)}\n`);
    return 1;
  }
  const trouble = typeof h?.ledger === "string" ? h.ledger : null;
  const note = backfillNote(b, h);
  const off = (await import("./mission-cli.ts")).missionOffNow(alignHomeFor(env)) ?? (typeof h?.mission_off === "string" ? h.mission_off : null);
  if (argv.includes("--json")) process.stdout.write(JSON.stringify({ ...b, ...(note ? { ingest_note: note } : {}), ...(off ? { mission_note: off } : {}), ...(trouble ? { ledger_note: trouble } : {}) }, null, 2) + "\n");
  else process.stdout.write([trouble, renderBrief(b), note, off].filter(Boolean).join("\n\n") + "\n");
  return 0;
}

const PROJECT_USAGE = `usage: align supervise project list
       align supervise project assign <workstream_id> <project_id> [--path-prefix <dir>/]
       align supervise project create <project_id> --label <label> --description <text> [--workstream <id>]... [--path-prefix <dir>/]...
       align supervise project merge <from_project_id> <into_project_id>
       align supervise project rename <project_id> [--label <label>] [--description <text>]
       align supervise project auto on|off      (off by default: projects are named after their repository, no external calls)
`;

/** `align supervise project ...`: inspect and correct the project enum (a human's choice is recorded with source "human"). */
export async function projectCommand(argv: string[], env: NodeJS.ProcessEnv = process.env, write: (s: string) => void = (s) => void process.stdout.write(s), endpoint?: Endpoint,
  call?: (args: Record<string, unknown>) => Promise<any>): Promise<number> {
  const [action, ...rest] = argv;
  const many = (name: string) => rest.flatMap((x, i) => (x === name && rest[i + 1] ? [rest[i + 1]] : []));
  const one = (name: string) => many(name)[0];
  const pos = rest.filter((x, i) => !x.startsWith("--") && !(i > 0 && rest[i - 1].startsWith("--")));
  let args: Record<string, unknown>;
  switch (action) {
    case "list":
      args = { action };
      break;
    case "assign":
      if (pos.length !== 2) return (process.stderr.write(PROJECT_USAGE), 2);
      args = { action, workstream_id: pos[0], project_id: pos[1], ...(one("--path-prefix") ? { path_prefix: one("--path-prefix") } : {}) };
      break;
    case "create":
      if (pos.length !== 1 || !one("--label") || !one("--description")) return (process.stderr.write(PROJECT_USAGE), 2);
      args = { action, project_id: pos[0], label: one("--label"), description: one("--description"), workstream_ids: many("--workstream"), path_prefixes: many("--path-prefix") };
      break;
    case "merge":
      if (pos.length !== 2) return (process.stderr.write(PROJECT_USAGE), 2);
      args = { action, from_project_id: pos[0], into_project_id: pos[1] };
      break;
    case "rename":
      if (pos.length !== 1 || (one("--label") === undefined && one("--description") === undefined)) return (process.stderr.write(PROJECT_USAGE), 2);
      args = { action, project_id: pos[0], ...(one("--label") !== undefined ? { label: one("--label") } : {}), ...(one("--description") !== undefined ? { description: one("--description") } : {}) };
      break;
    case "auto":
      if (pos.length !== 1 || !["on", "off"].includes(pos[0])) return (process.stderr.write(PROJECT_USAGE), 2);
      args = { action, enabled: pos[0] === "on" };
      break;
    default:
      process.stderr.write(PROJECT_USAGE);
      return 2;
  }
  const port = endpoint ?? cliPort(env);
  let r: any;
  try {
    r = await (call ? call(args) : callAlignTool(port, "align_project", args));
  } catch (err) {
    process.stderr.write(`align supervise project: ${(err as Error).message}\n`);
    return 1;
  }
  if (argv.includes("--json") || action !== "list") {
    write(JSON.stringify(r, null, 2) + "\n");
    return 0;
  }
  const out: string[] = [];
  for (const p of r.projects ?? []) {
    out.push(`${p.project_id}  ${plain(p.label)}  (${p.workstreams} workstream${p.workstreams === 1 ? "" : "s"})`);
    out.push(`    ${plain(p.description)}`);
    if (p.path_prefixes.length) out.push(`    paths: ${p.path_prefixes.map(plain).join(", ")}`);
  }
  if (!out.length) out.push("No projects yet.");
  if (r.unclassified_workstreams?.length) out.push("", `Not yet in a project: ${r.unclassified_workstreams.map(plain).join(", ")}`);
  out.push("", r.auto ? "Auto classification: on (new workstreams go to the OpenAI classifier once)" : "Auto classification: off (projects are named after their repository; align supervise project auto on to change)");
  write(out.join("\n") + "\n");
  return 0;
}

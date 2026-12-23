// A question to the goal's owner (LIM-2505; specs/align/local-agent.md "A finding may ask the goal's owner"). When the
// limit check finds that a shared session's work may conflict with a limit of its goal, the sync pass may ask that goal's
// owner once. What it sends is ids, fixed words, counts and times: never text, a path, a file name or a digest. The
// owner answers in the web app; the answer comes back as a directive and reaches the agent through the local
// supervisor's mailbox. The question's state is kept in the supervisor's ledger and nowhere else on this machine.
//
// Off until a person runs `align config questions on`. Every condition is checked again right before each send.
import crypto from "node:crypto";
import path from "node:path";
import { api, bindDevice, clockOffset, loadCredentials, saveClockOffset, serverIso, signedIn, stillBound } from "./api.ts";
import type { Ctx } from "./context.ts";
import { nowIso, tx } from "./db.ts";
import { loadFeed, loadMe } from "./goals.ts";
import { addNotice, getShare, renderHot } from "./hot.ts";
import { takeLease } from "./lease.ts";
import { enqueue } from "./share.ts";
import type { AnalysisNotice, Evidence } from "./shared/analysis.ts";
import { commitCounts } from "./shared/commits-notice.ts";
import { clean, endSentence, LIMIT_WORDS, personName, quoted } from "./shared/envelope.ts";
import { readJson } from "./shared/fsx.ts";
import { layout } from "./shared/layout.ts";
import type { GoalSnapshot, Limit, WireAnswer } from "./shared/types.ts";
import { ipcEndpoint } from "./supervision/platform/ipc.ts";
import { askSupervisor, MAX_IDS, type QuestionState } from "./supervision/question-client.ts";
import { recordedSupervisionHome } from "./supervision/v3/armed.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** How long a question waits for its owner, and how long once deferred; both from when the server created it. */
const WAIT_MS = 72 * HOUR_MS;
const DEFERRED_WAIT_MS = 7 * DAY_MS;
/** Ids and times of past questions are kept this long, as the server keeps a closed question. */
const KEEP_MS = 30 * DAY_MS;
/** Questions about one goal in seven days, as far as this machine knows. */
const WEEK_MAX = 3;
const RUN_MS = 3000;
const SEND_TIMEOUT_MS = 1500;

const QUESTION_ID = /^aq_[a-z2-7]{24}$/;
const ACTIONS = ["continue", "defer", "dismiss"];
const EVIDENCE: readonly Evidence[] = ["tool", "git", "file", "model", "example", "wording"];
const ON_FILES: readonly Evidence[] = ["tool", "git", "file"];

interface QuestionRow {
  id: string;
  local_id: string;
  epoch_id: string;
  goal_id: string;
  limit_id: string;
  created_at: string;
  closed: number;
}

interface Wire {
  id: string;
  epoch_id: string;
  goal_id: string;
  goal_version: number;
  limit_id: string;
  limit_type: Limit["type"];
  evidence: Evidence;
  reason: "crossed" | "after_answer";
  stretch: { first_at: string; last_at: string; turns: number; findings: number; files: number | null };
}

/** A queued question. Only `wire` is sent; `findings` are the ids of the local records it covers. */
interface Queued {
  ws: string;
  key: string;
  device: string;
  wire: Wire;
  findings: string[];
}

interface Finding extends AnalysisNotice {
  ended_at: string;
}

/** The parts of a stored analysis result this file reads. */
interface Result {
  goal: { id: string; epoch: string } | null;
  findings: AnalysisNotice[];
  notices: boolean;
}

const supervisorSocket = (ctx: Ctx) =>
  ipcEndpoint(ctx.env.ALIGN_SUPERVISION_HOME || recordedSupervisionHome(ctx.home) || path.join(ctx.env.HOME || "/", ".align-local"));

const readSupervisor = async (ctx: Ctx, body: { session_id?: string; directive_ids?: string[]; question_ids?: string[] }): Promise<QuestionState | null> => {
  const r = await askSupervisor(supervisorSocket(ctx), "read", body);
  return r && "ok" in r ? r.ok : null;
};

/** Asking is on: the person turned it on, and the limit check it depends on is on too. Read from disk each time. */
export function askingOn(home: string): boolean {
  const c = readJson<{ questions?: boolean; drift?: boolean }>(layout.config(home));
  return c?.questions === true && c.drift !== false;
}

const sameLimit = (a: Limit, b: Limit) => {
  const fields = (l: Limit) => JSON.stringify([l.type, l.text, l.path_anchors ?? [], l.example_crossing ?? null, l.example_within ?? null]);
  return fields(a) === fields(b);
};
const limitRef = (l: Pick<Limit, "type" | "text">) => `${LIMIT_WORDS[l.type] ?? "Must"} ${quoted(l.text, 200)}`;
const questionRow = (ctx: Ctx, id: string) => ctx.db.prepare("SELECT * FROM owner_questions WHERE id=?").get(id) as QuestionRow | undefined;
const goalOf = (json: string | null | undefined): GoalSnapshot | null => (json ? (JSON.parse(json) as GoalSnapshot) : null);
const epochLimits = (ctx: Ctx, epoch: string): Limit[] | null => {
  const row = ctx.db.prepare("SELECT limits FROM epochs WHERE epoch_id=?").get(epoch) as { limits: string | null } | undefined;
  return row?.limits ? (JSON.parse(row.limits) as Limit[]) : null;
};
/** The limit a question was about, from this machine's own copy: the epoch's, or the goal's as it is held now. */
const limitOf = (ctx: Ctx, q: QuestionRow): Limit | undefined =>
  epochLimits(ctx, q.epoch_id)?.find((l) => l.id === q.limit_id) ?? goalOf(getShare(ctx, q.local_id)?.goal_json)?.limits?.find((l) => l.id === q.limit_id);

/** The question's binding is still the session's, and its limit is still in the goal version this machine holds. */
function stillAbout(ctx: Ctx, q: Pick<QuestionRow, "local_id" | "epoch_id" | "goal_id" | "limit_id">): boolean {
  const share = getShare(ctx, q.local_id);
  return share?.state === "shared" && share.binding_epoch === q.epoch_id && share.binding_goal === q.goal_id
    && !!goalOf(share.goal_json)?.limits?.some((l) => l.id === q.limit_id);
}

function hush(ctx: Ctx, epoch: string, limit: string, until: number | null): void {
  ctx.db.prepare(`INSERT INTO question_waits(epoch_id, limit_id, until) VALUES(?,?,?) ON CONFLICT(epoch_id, limit_id)
    DO UPDATE SET until=CASE WHEN until IS NULL OR excluded.until IS NULL THEN NULL ELSE MAX(until, excluded.until) END`).run(epoch, limit, until);
}

// ---------- whether to ask ----------
/** The limit and the goal's owner when every condition the workspace side can check holds, else null. */
function mayAsk(ctx: Ctx, lid: string, about: { epoch: string; goal: string; limit: string }): { limit: Limit; owner: string } | null {
  if (!askingOn(ctx.home) || !signedIn(ctx.home) || !stillBound(ctx)) return null;
  const share = getShare(ctx, lid);
  if (share?.state !== "shared" || share.binding_epoch !== about.epoch || share.binding_goal !== about.goal) return null;
  const epoch = ctx.db.prepare("SELECT synced FROM epochs WHERE epoch_id=? AND local_id=?").get(about.epoch, lid) as { synced: number } | undefined;
  if (epoch?.synced !== 1) return null;
  const feed = loadFeed(ctx.home, share.workspace_id);
  const goal = feed?.goals.find((g) => g.id === about.goal);
  const me = loadMe(ctx.home)?.user.id;
  if (feed?.questions !== "on" || !goal || goal.status !== "active" || !me || !goal.owner?.id || goal.owner.id === me) return null;
  // The limit as it was when the session took the goal: one added or reworded since would let its author test guesses.
  const opened = epochLimits(ctx, about.epoch)?.find((l) => l.id === about.limit);
  const held = goalOf(share.goal_json)?.limits?.find((l) => l.id === about.limit);
  const current = goal.limits?.find((l) => l.id === about.limit);
  if (!opened || !held || !current || !sameLimit(opened, held) || !sameLimit(opened, current)) return null;
  if (ctx.db.prepare("SELECT 1 FROM owner_questions WHERE local_id=? AND closed=0").get(lid)) return null;
  if (ctx.db.prepare("SELECT 1 FROM question_waits WHERE epoch_id=? AND limit_id IN (?, '') AND (until IS NULL OR until > ?)").get(about.epoch, about.limit, Date.now())) return null;
  const week = new Date(Date.now() - 7 * DAY_MS).toISOString();
  if ((ctx.db.prepare("SELECT COUNT(*) AS n FROM owner_questions WHERE goal_id=? AND created_at>?").get(about.goal, week) as { n: number }).n >= WEEK_MAX) return null;
  return { limit: opened, owner: goal.owner.name };
}

/** The session's findings no question covers yet, under 24 hours old, oldest first: not one marked wrong, nor a reply-only
 *  one that was never shown, nor one about a commit when the person had not accepted the notice about commits. */
function openFindings(ctx: Ctx, lid: string, ws: string, epoch: string, goal: string): Finding[] {
  const since = new Date(Date.now() - DAY_MS).toISOString();
  const wrong = new Set((ctx.db.prepare("SELECT version, digest FROM analysis_feedback WHERE local_id=? AND kind='wrong'").all(lid) as { version: number; digest: string }[]).map((f) => `${f.version}:${f.digest}`));
  const rows = ctx.db.prepare("SELECT started_at, ended_at, result FROM analysis_results WHERE local_id=? AND ended_at>? ORDER BY ended_at, rowid").all(lid, since) as { started_at: string; ended_at: string; result: string }[];
  return rows.flatMap(({ started_at, ended_at, result }) => {
    const r = JSON.parse(result) as Result;
    if (r.goal?.id !== goal || r.goal.epoch !== epoch) return [];
    return r.findings.filter((f) => !f.question && (r.notices || f.evidence !== "wording") && !wrong.has(`${f.version}:${f.digest}`)
      && (f.evidence !== "git" || commitCounts(ctx.home, ws, started_at))).map((f) => ({ ...f, ended_at }));
  });
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const newId = () => `aq_${[...crypto.randomBytes(24)].map((b) => B32[b & 31]).join("")}`;
const cap = (n: number) => Math.min(n, 99);

/** The question for one stretch: the only place its bytes are made. */
function wireOf(ctx: Ctx, id: string, epoch: string, goal: string, limit: Limit, stretch: Finding[]): Wire {
  const offset = clockOffset(ctx.home);
  const seconds = (iso: string) => `${iso.slice(0, 19)}Z`;
  const e = ctx.db.prepare("SELECT starts_at, wire_offset FROM epochs WHERE epoch_id=?").get(epoch) as { starts_at: string; wire_offset: number | null };
  const opened = seconds(serverIso(e.starts_at, e.wire_offset ?? 0));
  const at = (iso: string) => [seconds(serverIso(iso, offset, true)), opened].sort()[1];
  const evidence = EVIDENCE.find((v) => stretch.some((f) => f.evidence === v))!;
  const answered = ctx.db.prepare(
    `SELECT 1 FROM owner_questions q JOIN goal_requests r ON r.local_id=q.local_id AND json_extract(r.json, '$.in_answer_to')=q.id
     WHERE q.local_id=(SELECT local_id FROM epochs WHERE epoch_id=?) AND q.goal_id=? AND q.limit_id=?`,
  ).get(epoch, goal, limit.id);
  return {
    id, epoch_id: epoch, goal_id: goal, goal_version: stretch[0].version, limit_id: limit.id, limit_type: limit.type, evidence,
    reason: answered ? "after_answer" : "crossed",
    stretch: {
      first_at: at(stretch[0].ended_at),
      last_at: at(stretch.at(-1)!.ended_at),
      turns: cap(new Set(stretch.map((f) => f.root)).size),
      findings: cap(stretch.length),
      // The digests are only compared with each other here, to count a file once. None is sent.
      files: ON_FILES.includes(evidence) ? cap(new Set(stretch.filter((f) => ON_FILES.includes(f.evidence)).map((f) => f.digest)).size) : null,
    },
  };
}

/** The queued question as it may be sent now, or null when a condition no longer holds. */
function recheck(ctx: Ctx, lid: string, q: Queued): { limit: Limit; owner: string; stretch: Finding[] } | null {
  const about = { epoch: q.wire.epoch_id, goal: q.wire.goal_id, limit: q.wire.limit_id };
  const ok = mayAsk(ctx, lid, about);
  const share = getShare(ctx, lid);
  if (!ok || share?.workspace_id !== q.ws || share.session_key !== q.key || loadCredentials(ctx.home)?.device_id !== q.device) return null;
  const ids = new Set(q.findings);
  const stretch = openFindings(ctx, lid, q.ws, about.epoch, about.goal).filter((f) => ids.has(f.id));
  return stretch.length === q.findings.length ? { ...ok, stretch } : null;
}

const answerable = (s: QuestionState | null) => !!s?.steering && s.session;
const nativeId = (ctx: Ctx, lid: string) => (ctx.db.prepare("SELECT native_id FROM sessions WHERE local_id=?").get(lid) as { native_id: string } | undefined)?.native_id;

/** Queue at most one question per session. */
async function propose(ctx: Ctx, deadline: number): Promise<void> {
  if (!askingOn(ctx.home) || !signedIn(ctx.home)) return;
  const sessions = ctx.db.prepare(
    `SELECT s.local_id, s.workspace_id, s.session_key, s.binding_epoch, s.binding_goal FROM shares s
     WHERE s.state='shared' AND s.binding_epoch IS NOT NULL AND s.binding_goal IS NOT NULL
       AND EXISTS (SELECT 1 FROM analysis_results r WHERE r.local_id=s.local_id AND r.ended_at>?)
       AND NOT EXISTS (SELECT 1 FROM sharing_outbox o WHERE o.local_id=s.local_id AND o.kind='question_ask')`,
  ).all(new Date(Date.now() - DAY_MS).toISOString()) as { local_id: string; workspace_id: string; session_key: string; binding_epoch: string; binding_goal: string }[];
  const device = loadCredentials(ctx.home)?.device_id;
  for (const s of sessions) {
    if (Date.now() >= deadline || !device) return;
    const findings = openFindings(ctx, s.local_id, s.workspace_id, s.binding_epoch, s.binding_goal);
    for (const limitId of new Set(findings.map((f) => f.limit.id))) {
      const ok = mayAsk(ctx, s.local_id, { epoch: s.binding_epoch, goal: s.binding_goal, limit: limitId });
      if (!ok) continue;
      const stretch = findings.filter((f) => f.limit.id === limitId && f.limit.text === ok.limit.text && f.limit.type === ok.limit.type);
      if (!stretch.length) continue;
      const wire = wireOf(ctx, newId(), s.binding_epoch, s.binding_goal, ok.limit, stretch);
      if ((wire.evidence === "example" || wire.evidence === "wording") && wire.stretch.turns < 2) continue;
      // Asked last, because it is the only check that leaves this process: is there a way back for an answer?
      const native = nativeId(ctx, s.local_id);
      if (!native || !answerable(await readSupervisor(ctx, { session_id: native }))) break;
      enqueue(ctx, s.local_id, "question_ask", { ws: s.workspace_id, key: s.session_key, device, wire, findings: stretch.map((f) => f.id) } satisfies Queued);
      break;
    }
  }
}

// ---------- sending ----------
const base = (ws: string, key: string) => `/api/v2/workspaces/${encodeURIComponent(ws)}/sessions/${encodeURIComponent(key)}/questions`;

/** The server took the question: remember its ids, mark the findings it covers, tell the person, and open it locally. */
async function accepted(ctx: Ctx, lid: string, q: Queued, ok: { limit: Limit; owner: string }, server: { created_at?: unknown; expires_at?: unknown } | undefined): Promise<void> {
  const created = typeof server?.created_at === "string" ? server.created_at : serverIso(nowIso(), clockOffset(ctx.home));
  const { wire } = q;
  tx(ctx.db, () => {
    ctx.db.prepare("INSERT OR IGNORE INTO owner_questions(id, local_id, epoch_id, goal_id, limit_id, created_at) VALUES(?,?,?,?,?,?)")
      .run(wire.id, lid, wire.epoch_id, wire.goal_id, wire.limit_id, created);
    hush(ctx, wire.epoch_id, wire.limit_id, Date.parse(created) - clockOffset(ctx.home) + DAY_MS);
    const covered = new Set(q.findings);
    for (const row of ctx.db.prepare("SELECT root, result FROM analysis_results WHERE local_id=?").all(lid) as { root: string; result: string }[]) {
      const r = JSON.parse(row.result) as Result;
      if (!r.findings.some((f) => covered.has(f.id))) continue;
      for (const f of r.findings) if (covered.has(f.id)) f.question = wire.id;
      ctx.db.prepare("UPDATE analysis_results SET result=? WHERE local_id=? AND root=?").run(JSON.stringify(r), lid, row.root);
    }
    addNotice(ctx, lid, `asked_${wire.id}`,
      `Align asked ${personName(ok.owner)}, who owns the goal, whether to go on. It sent which limit and when, and nothing the agent wrote, no file names and no paths. \`align config questions off\` turns asking off.`);
  });
  renderHot(ctx, lid);
  await openInLedger(ctx, questionRow(ctx, wire.id)!);
}

/** Send one queued question. True when nothing is left to send for it. */
async function send(ctx: Ctx, lid: string, q: Queued, queueId: number, deadline: number): Promise<{ done: boolean; sent: boolean }> {
  const drop = { done: true, sent: false };
  const native = nativeId(ctx, lid);
  if (!recheck(ctx, lid, q) || !native || !answerable(await readSupervisor(ctx, { session_id: native }))) return drop;
  let refused = false;
  const post = () => api(ctx, "POST", base(q.ws, q.key), {
    // Checked again with nothing in between: a question is never sent after asking was turned off.
    bodyAtSend: () => {
      if (!recheck(ctx, lid, q)) {
        refused = true;
        throw new Error("A condition for asking changed.");
      }
      return q.wire;
    },
    timeoutMs: Math.max(1, Math.min(SEND_TIMEOUT_MS, deadline - Date.now())), deadline, redirect: "error",
  });
  let r;
  try {
    r = await post();
    if (r.status === 400 && r.json?.error === "clock_skew") {
      const offset = Date.parse(String(r.json.server_time ?? "")) - Date.now();
      const ok = recheck(ctx, lid, q);
      if (!Number.isNaN(offset) && ok) {
        await saveClockOffset(ctx, offset);
        q.wire = wireOf(ctx, q.wire.id, q.wire.epoch_id, q.wire.goal_id, ok.limit, ok.stretch);
        ctx.db.prepare("UPDATE sharing_outbox SET payload=? WHERE id=?").run(JSON.stringify(q), queueId);
        r = await post();
      }
    }
  } catch (e) {
    if (refused) return drop;
    throw e;
  }
  const ok = recheck(ctx, lid, q);
  if (r.status === 200 || r.status === 201) {
    // Taken by the server, whatever changed here since: it is recorded, so it is listed and can be withdrawn.
    const goal = loadFeed(ctx.home, q.ws)?.goals.find((g) => g.id === q.wire.goal_id);
    const limit = ok?.limit ?? epochLimits(ctx, q.wire.epoch_id)?.find((l) => l.id === q.wire.limit_id);
    await accepted(ctx, lid, q, { limit: limit!, owner: ok?.owner ?? goal?.owner?.name ?? "" }, r.json?.question);
    return { done: true, sent: true };
  }
  if (r.status >= 500) return { done: false, sent: false };
  const code = typeof r.json?.error === "string" && /^[a-z_]{1,40}$/.test(r.json.error) ? r.json.error : `http_${r.status}`;
  ctx.log(`questions: the server refused ${code}`);
  const seconds = Number(r.json?.retry_after);
  const until = Number.isFinite(seconds) && seconds > 0 ? Date.now() + seconds * 1000 : null;
  // A budget and a rate limit are about the goal and the machine, not one limit: nothing else is asked in this epoch.
  if (r.status === 429) hush(ctx, q.wire.epoch_id, "", until ?? Date.now() + HOUR_MS);
  else if (code === "question_open") hush(ctx, q.wire.epoch_id, "", Date.now() + HOUR_MS);
  else hush(ctx, q.wire.epoch_id, q.wire.limit_id, until);
  return drop;
}

async function flush(ctx: Ctx, deadline: number): Promise<number> {
  let sent = 0;
  const rows = ctx.db.prepare("SELECT id, local_id, kind, payload, attempts FROM sharing_outbox WHERE kind IN ('question_ask','question_withdraw') AND next_at<=? ORDER BY id LIMIT 20").all(Date.now()) as
    { id: number; local_id: string; kind: string; payload: string; attempts: number }[];
  for (const row of rows) {
    if (Date.now() >= deadline || !signedIn(ctx.home) || !stillBound(ctx)) break;
    let done = false;
    try {
      if (row.kind === "question_ask") {
        const r = await send(ctx, row.local_id, JSON.parse(row.payload) as Queued, row.id, deadline);
        done = r.done;
        if (r.sent) sent++;
      } else {
        const w = JSON.parse(row.payload) as { ws: string; key: string; id: string };
        const r = await api(ctx, "POST", `${base(w.ws, w.key)}/${encodeURIComponent(w.id)}/withdraw`, { timeoutMs: Math.max(1, Math.min(SEND_TIMEOUT_MS, deadline - Date.now())), deadline, redirect: "error" });
        done = r.status < 500 && r.status !== 429;
        if (r.status === 200) {
          sent++;
          await closeQuestion(ctx, w.id);
        } else if (done) ctx.log(`questions: the server refused ${typeof r.json?.error === "string" ? r.json.error : `http_${r.status}`}`);
      }
    } catch {
      /* No answer: the same question goes again, with the same id. */
    }
    if (done) ctx.db.prepare("DELETE FROM sharing_outbox WHERE id=?").run(row.id);
    else ctx.db.prepare("UPDATE sharing_outbox SET attempts=attempts+1, next_at=? WHERE id=?").run(Date.now() + Math.min(300_000, 1000 * 2 ** Math.min(row.attempts, 9)), row.id);
  }
  return sent;
}

// ---------- the owner's answer ----------
interface PendingAnswer {
  directive_id: string;
  local_id: string;
  json: string;
}

const pendingAnswers = (ctx: Ctx) =>
  ctx.db.prepare(
    `SELECT d.id AS directive_id, ds.local_id AS local_id, d.json AS json FROM directives d JOIN directive_sessions ds ON ds.directive_id=d.id
     WHERE d.kind='answer' AND ds.state='received' ORDER BY d.seq LIMIT ?`,
  ).all(MAX_IDS) as unknown as PendingAnswer[];

function validAnswer(a: WireAnswer | null | undefined): a is WireAnswer {
  return !!a && typeof a === "object" && typeof a.question_id === "string" && QUESTION_ID.test(a.question_id) && ACTIONS.includes(a.action)
    && typeof a.goal?.id === "string" && typeof a.limit_id === "string" && typeof a.by?.name === "string";
}

const DID: Record<WireAnswer["action"], string> = {
  continue: "says to go on. The limit still applies",
  defer: "has seen it and will answer later. Nothing changes until then",
  dismiss: "marked the finding as wrong. Nothing changes",
};

/**
 * An `answer` directive for one owned session, inside the directive's transaction. `received` here means the agent has
 * yet to get it; `stale` that only the person hears of it, because the session left that goal or the limit is gone.
 */
export function applyAnswer(ctx: Ctx, directiveId: string, a: WireAnswer | null | undefined, lid: string, at: string): "received" | "stale" {
  if (!validAnswer(a)) return "stale";
  const q = questionRow(ctx, a.question_id);
  const mine = q?.local_id === lid ? q : undefined;
  const who = clean(a.by.name, 50) || "The goal's owner";
  if (mine && a.action !== "defer") {
    hush(ctx, mine.epoch_id, mine.limit_id, null);
    // The same local mark as `::align drift wrong`, on the findings behind the question. It stays on this machine.
    if (a.action === "dismiss") {
      for (const { result } of ctx.db.prepare("SELECT result FROM analysis_results WHERE local_id=?").all(lid) as { result: string }[]) {
        for (const f of (JSON.parse(result) as Result).findings) {
          if (f.question === mine.id) ctx.db.prepare("INSERT OR IGNORE INTO analysis_feedback VALUES (?,?,?,?,?,?,?)").run(lid, f.root, "wrong", f.id, f.version, at, f.digest);
        }
      }
      ctx.db.prepare("INSERT OR IGNORE INTO analysis_projection (local_id) VALUES (?)").run(lid);
    }
  }
  const limit = mine && limitOf(ctx, mine);
  if (!mine || !stillAbout(ctx, mine)) {
    addNotice(ctx, lid, `answer_${directiveId}`, `Align: ${who} answered a question about this session's earlier goal${limit ? ` or limit (${limitRef(limit)})` : ""}. It no longer applies, so the agent is not told.`);
    return "stale";
  }
  addNotice(ctx, lid, `answer_${directiveId}`, `Align: ${who}, who owns the goal, answered the question about its limit${limit ? ` ${limitRef(limit)}` : ""}: ${who} ${DID[a.action]}. The agent is told once.`);
  return "received";
}

/** What the agent reads: Align's own words around the limit's text, which is quoted. Never anything the owner typed. */
function answerBody(a: WireAnswer, limit: Pick<Limit, "type" | "text"> | undefined): string {
  const about = limit ? `the question about the goal's limit ${endSentence(limitRef(limit))}` : "the question about one of the goal's limits.";
  if (a.action === "continue") return `The goal's owner has seen ${about} You may carry on under the goal. The limit still applies.`;
  if (a.action === "defer") return `The goal's owner has seen ${about} They will answer later. Nothing changes until then.`;
  return `The goal's owner marked the finding as wrong. It was behind ${about} Nothing changes.`;
}

const createdMs = (ctx: Ctx, q: QuestionRow) => Date.parse(q.created_at) - clockOffset(ctx.home);
const deferred = (ctx: Ctx, id: string) => !!ctx.db.prepare("SELECT 1 FROM directives WHERE kind='answer' AND json_extract(json, '$.answer.question_id')=? AND json_extract(json, '$.answer.action')='defer'").get(id);
const endsAt = (ctx: Ctx, q: QuestionRow) => createdMs(ctx, q) + (deferred(ctx, q.id) ? DEFERRED_WAIT_MS : WAIT_MS);

async function openInLedger(ctx: Ctx, q: QuestionRow) {
  const native = nativeId(ctx, q.local_id);
  const limit = limitOf(ctx, q);
  if (!native) return null;
  return askSupervisor(supervisorSocket(ctx), "open", {
    question_id: q.id, session_id: native, expires_at: endsAt(ctx, q),
    question: `Asked the goal's owner whether to go on: this session's work may conflict with ${limit ? limitRef(limit) : "one of the goal's limits"}.`,
  });
}

const settle = (ctx: Ctx, id: string) => ctx.db.prepare("UPDATE owner_questions SET closed=1 WHERE id=?").run(id);

/** Close the question in the supervisor's ledger. While the supervisor is down the row stays, and a later pass closes it. */
async function closeQuestion(ctx: Ctx, id: string, requestId?: string): Promise<void> {
  const r = await askSupervisor(supervisorSocket(ctx), "close", { question_id: id, ...(requestId ? { request_id: requestId } : {}) });
  if (r) settle(ctx, id);
}

/** Hand over the answers that came, read which were delivered, and close the questions that ended. */
async function followUp(ctx: Ctx, deadline: number): Promise<void> {
  const answers = pendingAnswers(ctx);
  const open = ctx.db.prepare("SELECT * FROM owner_questions WHERE closed=0 ORDER BY created_at LIMIT ?").all(MAX_IDS) as unknown as QuestionRow[];
  if (!answers.length && !open.length) return;
  const ledger = await readSupervisor(ctx, { directive_ids: answers.map((a) => a.directive_id), question_ids: open.map((q) => q.id) });
  const finish = (a: PendingAnswer, state: "applied" | "stale", notice?: string) => {
    tx(ctx.db, () => {
      ctx.db.prepare("UPDATE directive_sessions SET state=? WHERE directive_id=? AND local_id=?").run(state, a.directive_id, a.local_id);
      const key = getShare(ctx, a.local_id)?.session_key;
      if (state === "applied" && key) enqueue(ctx, a.local_id, "receipt", { directive_id: a.directive_id, body: { session_key: key, state: "applied", at: nowIso() } });
      if (notice) addNotice(ctx, a.local_id, `answer_lost_${a.directive_id}`, notice);
    });
    renderHot(ctx, a.local_id);
  };
  const waiting = new Set<string>();
  for (const a of answers) {
    if (Date.now() >= deadline) return;
    const answer = (JSON.parse(a.json) as { answer: WireAnswer }).answer;
    const q = questionRow(ctx, answer.question_id);
    const lost = `Align: ${clean(answer.by.name, 50) || "The goal's owner"}'s answer about the goal's limit did not reach the agent.`;
    const status = ledger?.answers[a.directive_id];
    if (status === "delivered") finish(a, "applied");
    else if (status === "expired" || status === "cancelled") finish(a, "stale", lost);
    else if (status) continue;
    else if (!q || !stillAbout(ctx, q)) finish(a, "stale", `${lost} The session moved to another goal first.`);
    else if (Date.now() >= endsAt(ctx, q)) finish(a, "stale", `${lost} The local supervisor was not running in time.`);
    else {
      waiting.add(q.id);
      if (!ledger) continue;
      await openInLedger(ctx, q); // the same one again when it is already there
      const r = await askSupervisor(supervisorSocket(ctx), "answer", {
        question_id: q.id, directive_id: a.directive_id, action: answer.action, owner: clean(answer.by.name, 100) || "the goal's owner",
        goal_title: clean(goalOf(getShare(ctx, a.local_id)?.goal_json)?.title, 200) || "this goal", body: answerBody(answer, limitOf(ctx, q)),
        ...(answer.action === "defer" ? { expires_at: createdMs(ctx, q) + DEFERRED_WAIT_MS } : {}),
      });
      if (r && "refused" in r) finish(a, "stale", lost);
      if (r) waiting.delete(q.id);
      if (r && "ok" in r && answer.action !== "defer") settle(ctx, q.id);
    }
  }
  for (const q of open) {
    if (Date.now() >= deadline) return;
    if (waiting.has(q.id) || questionRow(ctx, q.id)?.closed) continue;
    const request = ctx.db.prepare("SELECT request_id FROM goal_requests WHERE local_id=? AND json_extract(json, '$.in_answer_to')=?").get(q.local_id, q.id) as { request_id: string } | undefined;
    const inLedger = ledger?.questions[q.id];
    if (request) await closeQuestion(ctx, q.id, request.request_id);
    else if (!stillAbout(ctx, q) || Date.now() >= endsAt(ctx, q)) await closeQuestion(ctx, q.id);
    else if (inLedger && inLedger.status !== "open") settle(ctx, q.id);
    else if (ledger && !inLedger) await openInLedger(ctx, q);
    // Past the longest wait, a supervisor that never came back has nothing open that could still be answered.
    if (Date.now() >= createdMs(ctx, q) + DEFERRED_WAIT_MS) settle(ctx, q.id);
  }
}

function prune(ctx: Ctx): void {
  ctx.db.prepare("DELETE FROM owner_questions WHERE closed=1 AND (created_at<? OR local_id NOT IN (SELECT local_id FROM shares))").run(new Date(Date.now() - KEEP_MS).toISOString());
  ctx.db.prepare("DELETE FROM question_waits WHERE until<=? OR epoch_id NOT IN (SELECT epoch_id FROM epochs)").run(Date.now());
}

/** The questions part of a sync pass, after the limit check. It never delays a hook: hooks only start the pass. */
export async function runQuestions(ctx: Ctx): Promise<number> {
  const work = () => !!ctx.db.prepare(
    `SELECT 1 FROM owner_questions UNION ALL SELECT 1 FROM question_waits UNION ALL SELECT 1 FROM sharing_outbox WHERE kind IN ('question_ask','question_withdraw')
     UNION ALL SELECT 1 FROM directives d JOIN directive_sessions ds ON ds.directive_id=d.id WHERE d.kind='answer' AND ds.state='received' LIMIT 1`,
  ).get();
  if (!askingOn(ctx.home) && !work()) return 0;
  const unlock = takeLease(ctx, "analysis");
  if (!unlock) return 0;
  const unbind = bindDevice(ctx);
  const deadline = Date.now() + RUN_MS;
  try {
    await followUp(ctx, deadline);
    await propose(ctx, deadline);
    const sent = await flush(ctx, deadline);
    prune(ctx);
    return sent;
  } finally {
    unbind();
    unlock();
  }
}

// ---------- the developer's side ----------
/** Take back the session's waiting question (`id`, or whichever waits). One not sent yet is dropped. Returns the id. */
export function withdrawQuestion(ctx: Ctx, lid: string, id?: string): string | null {
  return tx(ctx.db, () => {
    const queued = ctx.db.prepare("SELECT id, payload FROM sharing_outbox WHERE local_id=? AND kind='question_ask'").all(lid) as { id: number; payload: string }[];
    const q = ctx.db.prepare("SELECT * FROM owner_questions WHERE local_id=? AND closed=0 AND (? IS NULL OR id=?)").get(lid, id ?? null, id ?? null) as QuestionRow | undefined;
    const share = getShare(ctx, lid);
    if (q && share) {
      const already = ctx.db.prepare("SELECT 1 FROM sharing_outbox WHERE kind='question_withdraw' AND json_extract(payload, '$.id')=?").get(q.id);
      if (!already) enqueue(ctx, lid, "question_withdraw", { ws: share.workspace_id, key: share.session_key, id: q.id });
      return q.id;
    }
    for (const row of queued) {
      const { wire } = JSON.parse(row.payload) as Queued;
      if (id && wire.id !== id) continue;
      // An attempt may have reached the server without an answer, so the server is asked to withdraw it too.
      const attempts = (ctx.db.prepare("SELECT attempts FROM sharing_outbox WHERE id=?").get(row.id) as { attempts: number }).attempts;
      ctx.db.prepare("DELETE FROM sharing_outbox WHERE id=?").run(row.id);
      hush(ctx, wire.epoch_id, wire.limit_id, Date.now() + DAY_MS);
      if (attempts && share) enqueue(ctx, lid, "question_withdraw", { ws: share.workspace_id, key: share.session_key, id: wire.id });
      return wire.id;
    }
    return null;
  });
}

export interface ListedQuestion {
  id: string;
  local_id: string;
  limit: string;
  state: string;
  created_at: string;
  expires_at: string;
  open: boolean;
}

/** The questions this machine sent, newest first, with the state the supervisor's ledger has. No network. */
export async function listQuestions(ctx: Ctx): Promise<{ questions: ListedQuestion[]; canAsk: boolean }> {
  const rows = ctx.db.prepare("SELECT * FROM owner_questions ORDER BY created_at DESC LIMIT ?").all(MAX_IDS) as unknown as QuestionRow[];
  const ledger = await readSupervisor(ctx, { question_ids: rows.map((q) => q.id) });
  const questions = rows.map((q) => {
    const said = ctx.db.prepare("SELECT json_extract(json, '$.answer.action') AS action FROM directives WHERE kind='answer' AND json_extract(json, '$.answer.question_id')=? ORDER BY seq DESC LIMIT 1").get(q.id) as { action: string } | undefined;
    const request = ctx.db.prepare("SELECT type FROM goal_requests WHERE local_id=? AND json_extract(json, '$.in_answer_to')=?").get(q.local_id, q.id) as { type: string } | undefined;
    const status = ledger?.questions[q.id]?.status;
    const limit = limitOf(ctx, q);
    const state = request ? `answered: ${request.type === "switch_goal" ? "switch goal" : "steer"}`
      : said && said.action !== "defer" ? `answered: ${said.action}`
      : q.closed || status === "dismissed" ? "closed"
      : said ? "deferred by the owner" : status === "open" ? "waiting for the owner" : "unknown while the local supervisor is not running";
    return { id: q.id, local_id: q.local_id, limit: limit ? limitRef(limit) : q.limit_id, state, created_at: q.created_at, expires_at: new Date(Date.parse(q.created_at) + (said?.action === "defer" ? DEFERRED_WAIT_MS : WAIT_MS)).toISOString(), open: !q.closed };
  });
  return { questions, canAsk: !!ledger?.steering };
}

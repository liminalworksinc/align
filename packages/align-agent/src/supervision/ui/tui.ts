// `align top` (PLAN PR 6 task 10, spec 3.1, pr6.md 2.3): Mission Control in a terminal. It reads the same state the
// browser page reads (GET /ui/state, ui/state.ts UiStateV1) over align-d's private socket or pipe (ui/client.ts), and
// every action goes through the same /ui routes (ui/routes.ts), so align-d decides what each action needs.
//
// Sections, as in the spec 3.1 mockup: a header with ALIGN MISSION CONTROL and [On a Call: ON|OFF], NEEDS YOUR CALL
// (the rows and the order of engine/needs-you.ts, as on the page), MISSIONS (two lines each, its goals and task where it
// is shared, and an action line for the selected one), EXTERNAL RECEIPTS (TODAY), RESOURCES, then one line of keys. Under
// the header: the client-error banner, the result of the last action, the offline banner and the state's warnings. Status
// words are ASCII in both character sets: OK (passed, sent), !! (failing, needs you), .. (waiting, running, not checked)
// (D9: no emoji). Box drawing characters appear only in Unicode mode; ASCII mode draws with + - |.
//
// Every string from the state passes cleanText before it is drawn: terminal escape sequences (OSC 52 clipboard writes
// and title changes included), controls, bidi and zero-width characters removed, em and en dashes replaced, emoji
// dropped, white space folded. align-d already cleans the state (ui/state.ts); this is the second pass pr6.md 6.5 asks
// for, so a frame never holds an ESC byte unless color is on, and then only Align's own color codes.
//
// Keys: q quit; j and k (or the arrows) move; Enter details; h handoff notes; c On a Call on or off; p pause and u resume
// the mission; P Mission Pass for 24 hours (or end it); a approve and d deny the selected held send; x dismiss an alert;
// o open the browser page; r refresh; ? help; Esc back. align top has no key for "Lock to design only" (the page's button, POST
// /ui/mission/:id/mode): Enter shows it with its command, the person's own lock, to run in their terminal. Every
// action calls its /ui route first. A 202 means the approval window opened on this
// Mac, and align top asks GET /ui/confirm/<id> on each refresh until it is answered. A 409 that carries argv means
// this machine confirms in a terminal: align top leaves raw mode and the alternate screen, runs that CLI command in
// this process (it makes the person check and asks for the approval key itself), then takes the screen back. Only the
// loosenings the /ui routes ask for are run that way (RUNNABLE); any other command is shown for the person to type.
//
// The terminal is given back (cursor shown, alternate screen left, raw mode off) on q, Ctrl+C, SIGINT, SIGTERM,
// SIGBREAK (Windows), an error while drawing or handling a key, and process exit.
//
// Not a terminal, or --once: one snapshot (renderSnapshot, no escape sequences). --json: the state as JSON.
// --offline: the state read from the ledger with align-d not running (ui/state.ts readOnlyState), with the banner
// "Background service is not running; showing saved state." and every action off.
//
// The terminal bell (PLAN Deferred item 24, spec 3.1 universal fallback): while align top runs in a terminal, it rings
// once (BEL) when the status badge's needs_call or high count rises from one refresh to the next. Never on the first
// state, never in --once, --json or a snapshot.
import { replaceEmDashes, stripUnsafeText } from "../engine/text-checks.ts";
import { allowTerminalCodes } from "../terminal-text.ts";
import type { UiClient } from "./client.ts";
import type { UiGoal, UiMission, UiMissionEvidence, UiMissionLaunch, UiNeedsCall, UiReceipt, UiResources, UiSend, UiStateV1, UiStep } from "./state.ts";

// ---- Texts and limits -----------------------------------------------------------------------------------------------

export const TOP_USAGE = [
  "Usage: align top [--once] [--json] [--interval <n>s] [--ascii] [--no-color] [--offline]",
  "Mission Control in this terminal: what needs your call, your missions, today's external receipts and resources.",
  "  --once        print one snapshot and exit",
  "  --json        print the state as JSON and exit",
  "  --interval    how often to refresh, from 0.5s to 3600s (default 1s)",
  "  --ascii       draw with plain ASCII characters only",
  "  --no-color    no colors (NO_COLOR does the same)",
  "  --offline     show the state saved by the background service while it is not running; actions are off",
].join("\n");

/**
 * The B7 text for a background service that is not there. The same words as remote-cli.ts SERVICE_DOWN_TEXT (a test
 * pins them equal); kept here so the terminal view does not load the remote command module.
 */
export const SERVICE_DOWN_TEXT = "The Align background service is not running. Start it with `align open` (in the background) or `align supervise up` (in this terminal).";
/** The banner of `align top --offline`. */
export const OFFLINE_BANNER = "Background service is not running; showing saved state.";
/** What an action key says while --offline. */
export const ACTIONS_OFF_TEXT = "Actions are off: the background service is not running. Start it with `align open`.";
/** A service that answers but serves no /ui routes. */
export const NO_UI_TEXT = "This Align background service does not serve Mission Control: it is an earlier version. Stop it with `align supervise stop`, then run `align open`.";
/** A service that is closing. */
export const STOPPING_TEXT = "The Align background service is stopping. Start it again with `align open`.";
/** A reply that is not a state this version reads. */
export const BAD_STATE_TEXT = "The background service sent a state this version of align top cannot read. Stop it with `align supervise stop`, then run `align open`.";
/** --offline with no ledger to read. */
export const NO_SAVED_STATE_TEXT = "There is no saved state to show: Align has not recorded anything in this supervision home yet.";
/** P on a mission no pass would change (ui/state.ts missionActions). */
export const NO_GATE_TEXT = "A Mission Pass lets agents go on under a gated lock, and this mission has none.";
/** A 202 from a loosening: the approval window is open on this Mac (ui/confirm.ts UI_TOUCH_ID_TEXT). */
export const TOUCH_ID_WAIT_TEXT = "Confirm with Touch ID on this Mac.";

export const TOP_MIN_COLS = 60;
export const TOP_MIN_ROWS = 15;
export const TOP_INTERVAL_DEFAULT_MS = 1_000;
export const TOP_INTERVAL_MIN_MS = 500;
export const TOP_INTERVAL_MAX_MS = 3_600_000;
/** How long a one-line result stays in the key line. */
const FLASH_MS = 6_000;
/** How long align top keeps asking about an approval window. */
const CONFIRM_WAIT_MS = 5 * 60_000;
/** Lines at most for the banners and the last result under the header. */
const BANNER_LINES_MAX = 4;

/**
 * The commands a 409 from /ui may name for an in-process run: the loosenings the /ui routes ask for (fleet call off,
 * mission pass, approve-action, mode), as ui/confirm.ts terminalCommand writes them. Anything else is shown as text.
 */
export const RUNNABLE: ReadonlySet<string> = new Set(["fleet", "mission", "approve-action", "mode"]);
const ARGV_MAX = 16;
const ARGV_WORD_MAX = 400;

// The id shapes the /ui routes take (engine/missions.ts MISSION_ID, ui/routes.ts ACTION_ID and CONFIRM_ID). A path is
// built only from an id that has its shape.
const MISSION_ID = /^ms_[a-f0-9]{16}$/;
const ACTION_ID = /^ea_[0-9a-f]{12}$/;
const CONFIRM_ID = /^cf_[0-9a-f]{16}$/;

const SERVICE_DOWN_CODES: ReadonlySet<string> = new Set(["ENOENT", "ECONNREFUSED"]);
/** Said of a service that took the connection and did not answer before the time limit (ui/client.ts). */
export const SERVICE_SLOW_TEXT = "The Align background service is running but did not answer in time.";

// ---- Text width and cleaning ----------------------------------------------------------------------------------------

const EMOJI = /\p{Extended_Pictographic}\ufe0f?|[\u{1F1E6}-\u{1F1FF}]|\u20e3/gu;
const ZERO_WIDTH = /[\u200b-\u200f\u2060-\u2064\ufe00-\ufe0f\ufeff]/;
const COMBINING = /\p{Mn}|\p{Me}/u;

/** Code points East Asian Wide or Fullwidth: two columns. */
function wide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0x303e) || (cp >= 0x3041 && cp <= 0x33ff) || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xa000 && cp <= 0xa4cf) || (cp >= 0xa960 && cp <= 0xa97f) || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (ZERO_WIDTH.test(ch) || COMBINING.test(ch)) return 0;
  return wide(cp) ? 2 : 1;
}

/** Columns a string takes in a terminal: code points, East Asian wide ones count 2, combining and zero-width ones 0. */
export function displayWidth(s: string): number {
  let n = 0;
  for (const ch of String(s ?? "")) n += charWidth(ch);
  return n;
}

/** The longest start of s that takes at most width columns. */
function cutTo(s: string, width: number): string {
  let out = "";
  let n = 0;
  for (const ch of s) {
    const w = charWidth(ch);
    if (n + w > width) break;
    out += ch;
    n += w;
  }
  return out;
}

/**
 * Text from the state made safe and plain for a terminal line: escape sequences, controls, bidi and zero-width
 * characters removed (engine/text-checks.ts stripUnsafeText), em and en dashes replaced, emoji dropped, white space
 * folded to single spaces. Anything that is not a string is "".
 */
export function cleanText(v: unknown): string {
  if (typeof v !== "string" || !v) return "";
  return replaceEmDashes(stripUnsafeText(v, false))
    .replace(/[\u2013\u2014\u2015\u2212]/g, "-")
    .replace(EMOJI, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** cleanText, then cut to width columns with "..." when it does not fit. */
export function fit(s: string, width: number): string {
  const t = cleanText(s);
  const w = Math.max(0, Math.floor(width));
  if (displayWidth(t) <= w) return t;
  return w <= 3 ? cutTo(t, w) : `${cutTo(t, w - 3)}...`;
}

/** Words of text in lines of at most width columns; a word longer than a line is cut. At most maxLines lines. */
function wrap(text: string, width: number, maxLines = Infinity): string[] {
  const words = cleanText(text).split(" ").filter(Boolean);
  const out: string[] = [];
  let line = "";
  for (const word of words) {
    let w = word;
    while (displayWidth(w) > width) {
      if (line) {
        out.push(line);
        line = "";
      }
      const head = cutTo(w, width);
      out.push(head);
      w = w.slice(head.length);
    }
    if (!w) continue;
    if (!line) line = w;
    else if (displayWidth(line) + 1 + displayWidth(w) <= width) line += ` ${w}`;
    else {
      out.push(line);
      line = w;
    }
  }
  if (line) out.push(line);
  if (out.length > maxLines) {
    const kept = out.slice(0, maxLines);
    const last = kept[maxLines - 1];
    kept[maxLines - 1] = displayWidth(last) + 3 <= width ? `${last}...` : `${cutTo(last, Math.max(0, width - 3))}...`;
    return kept;
  }
  return out;
}

// ---- Segments: text with an optional color ---------------------------------------------------------------------------

type Style = "ok" | "bad" | "wait" | "head" | "sel";
interface Seg { readonly t: string; readonly s?: Style }
type Line = Seg[];

const SGR: Readonly<Record<Style, string>> = { ok: "\x1b[32m", bad: "\x1b[31m", wait: "\x1b[33m", head: "\x1b[1m", sel: "\x1b[1m" };
const seg = (t: string, s?: Style): Seg => (s ? { t, s } : { t });

function lineWidth(l: Line): number {
  return l.reduce((n, x) => n + displayWidth(x.t), 0);
}

/** A line cut to width columns, "..." marking the cut. */
function fitLine(l: Line, width: number): Line {
  if (lineWidth(l) <= width) return l;
  const room = width <= 3 ? width : width - 3;
  const out: Line = [];
  let left = room;
  for (const x of l) {
    if (left <= 0) break;
    const w = displayWidth(x.t);
    if (w <= left) {
      out.push(x);
      left -= w;
    } else {
      out.push(seg(cutTo(x.t, left), x.s));
      left = 0;
    }
  }
  if (width > 3) out.push(seg("..."));
  return out;
}

function toText(l: Line, color: boolean): string {
  return l.map((x) => (color && x.s && x.t ? `${SGR[x.s]}${x.t}\x1b[0m` : x.t)).join("");
}

// ---- Frames ---------------------------------------------------------------------------------------------------------

/** The result of an action: OK done, !! failed, .. waiting or for your information. */
export interface Flash { text: string; word: "OK" | "!!" | ".." }

export type TuiView =
  | { kind: "main" }
  | { kind: "handoff"; missionId: string; text: string; scroll: number }
  | { kind: "help"; scroll?: number }
  | { kind: "notice"; text: string; scroll?: number };

export interface FrameOptions {
  cols: number;
  rows: number;
  charset: "unicode" | "ascii";
  color: boolean;
  now: number;
  /** Index into selectableItems(state); out of range selects nothing. */
  selected: number;
  view: TuiView;
  /** The client-error banner (align-d could not be read), or null. */
  banner: string | null;
  /** The result of the last action, shown under the header with its status word, or null. */
  flash?: Flash | null;
  /** Show clock times in UTC (tests); default the local time zone. */
  utc?: boolean;
}

const BOX = {
  unicode: { tl: "\u250c", tr: "\u2510", bl: "\u2514", br: "\u2518", h: "\u2500", v: "\u2502", lj: "\u251c", rj: "\u2524" },
  ascii: { tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|", lj: "+", rj: "+" },
} as const;
type Box = (typeof BOX)[keyof typeof BOX];

/** Something j and k select: a NEEDS YOUR CALL item, then each mission. */
export type Selectable = { kind: "call"; item: UiNeedsCall } | { kind: "mission"; item: UiMission };

const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** What j and k move over, in screen order: NEEDS YOUR CALL items, then missions. */
export function selectableItems(state: UiStateV1 | null): Selectable[] {
  if (!state) return [];
  return [
    ...arr<UiNeedsCall>(state.needs_call).filter((x) => x && typeof x === "object").map((item) => ({ kind: "call" as const, item })),
    ...arr<UiMission>(state.missions).filter((x) => x && typeof x === "object").map((item) => ({ kind: "mission" as const, item })),
  ];
}

/** The key that follows an item across refreshes. */
export function selectableKey(s: Selectable): string {
  return `${s.kind}:${cleanText(String(s.item.id ?? ""))}`;
}

function two(n: number): string {
  return String(n).padStart(2, "0");
}

/** HH:MM of a time, in the local time zone or UTC. */
function clock(ms: number, utc: boolean): string {
  const d = new Date(ms);
  return utc ? `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}` : `${two(d.getHours())}:${two(d.getMinutes())}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** clock(), with the date before it when the time is not on the same day as now: "Dec 23 14:30". */
function when(ms: number, now: number, utc: boolean): string {
  const d = new Date(ms);
  const date = (x: Date): string => (utc ? `${MONTHS[x.getUTCMonth()]} ${x.getUTCDate()}` : `${MONTHS[x.getMonth()]} ${x.getDate()}`);
  const day = date(d);
  return `${day === date(new Date(now)) ? "" : `${day} `}${clock(ms, utc)}`;
}

/** A span such as 45m, 3h or 2d (rounded up to the minute). */
function span(ms: number): string {
  const m = Math.max(1, Math.ceil(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function money(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

function bytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} GB`;
  return `${Math.max(0, Math.round(n / 1e6))} MB`;
}

function missionWord(m: UiMission): { t: string; s: Style } {
  const v = m.verification;
  const waits = m.now ? m.now.word === "waiting" || m.now.word === "limit" : m.status === "waiting_human";
  if (v?.passed === false || v?.state === "failing" || v?.state === "stuck_loop" || waits || m.status === "stalled" || m.pr?.ci === "failing") return { t: "!!", s: "bad" };
  if (v?.state === "check_passed" || (v?.state === "idle" && v.passed)) return { t: "OK", s: "ok" };
  return { t: "..", s: "wait" };
}

function callWord(c: UiNeedsCall): { t: string; s: Style } {
  return c.quiet ? { t: "..", s: "wait" } : { t: "!!", s: "bad" };
}

/** What is known of a mission's sessions (ui/state.ts missionNow), in words; null from a service that does not say. */
function nowText(m: UiMission, now: number, utc: boolean): string | null {
  const n = m.now;
  if (!n || typeof n !== "object") return null;
  const at = num(n.at);
  switch (n.word) {
    case "waiting": return `waiting for you${at !== null ? ` since ${when(at, now, utc)}` : ""}`;
    case "working": return "working";
    case "quiet": return `no activity${at !== null ? ` for ${span(now - at)}` : ""}`;
    case "limit": return at !== null ? `usage limit until ${when(at, now, utc)}` : "stopped at a usage limit";
    case "paused": return `paused${at !== null ? ` since ${when(at, now, utc)}` : ""}`;
    default: return at !== null ? `stopped ${span(now - at)} ago` : "no sessions yet";
  }
}

function receiptWord(r: UiReceipt): { t: string; s: Style } {
  if (r.status === "failed") return { t: "!!", s: "bad" };
  if (r.status === "drafted") return { t: "..", s: "wait" };
  return { t: "OK", s: "ok" };
}

function verificationText(m: UiMission, now: number, utc: boolean): Seg[] {
  const v = m.verification;
  const open = cleanText(v?.no_result);
  const more = [
    open && `${open} ${v.no_result_why === "no_tests" ? "ran no tests" : v.no_result_why ? "exited 0, but its output reports failures" : "has no result"}`,
    v?.beside && `does not count: ${cleanText(v.beside)}`, v?.checkouts && `checkouts: ${cleanText(v.checkouts)}`,
  ].filter(Boolean).join("; ");
  if (!more) return decidingCheckText(m, now, utc);
  // With no edit and no finished check, the one that started is all there is to say.
  const said = open && v.state === "idle" && v.passed === undefined ? [] : decidingCheckText(m, now, utc);
  return [...said, seg(`${said.length ? "; " : ""}${more}`)];
}

/** The check that decides: what ran, how it ended and when, and what changed after it. The words of the page's checkWords. */
function decidingCheckText(m: UiMission, now: number, utc: boolean): Seg[] {
  const v = m.verification ?? ({} as UiMission["verification"]);
  const check = cleanText(v.check) || "the check";
  const at = num(v.at);
  const ran = at !== null ? ` ${when(at, now, utc)}` : "";
  if (v.state === "stuck_loop") return [seg("!!", "bad"), seg(` keeps repeating: ${cleanText(v.loop) || "the same step"}`)];
  if (v.passed === false || v.state === "failing") return [seg("!!", "bad"), seg(` ${check} failed${ran}`)];
  if (v.state === "check_passed" || (v.state === "idle" && v.passed)) return [seg("OK", "ok"), seg(` ${check} passed${ran}`)];
  if (v.state === "unverified") return [seg(".."), seg(v.passed ? ` changed since ${check} passed${ran}` : " changed, and no check has passed since")];
  return [seg("no check in 24h")];
}

function harnessText(m: UiMission): string {
  const hs = arr<UiMission["harnesses"][number]>(m.harnesses).filter((h) => h && typeof h === "object");
  const live = hs.filter((h) => h.live);
  const shown = live.length ? live : hs;
  return shown.map((h) => [cleanText(h.label), cleanText(h.model)].filter(Boolean).join(" ")).filter(Boolean).join(", ");
}

/**
 * Who paused this mission's sessions: the first label, and how many other labels there are. The labels are
 * ui/state.ts pausedByLabel's ("paused for your call", "paused by you"); the leading "paused" is dropped after the
 * count, so the line reads "2 paused (for your call, +1 more)".
 */
function pausedText(m: UiMission): string | null {
  const n = num(m.paused_sessions) ?? 0;
  if (n <= 0) return null;
  const labels = [...new Set(arr<UiMission["paused"][number]>(m.paused).filter((p) => !p?.note).map((p) => cleanText(p?.paused_by_label).replace(/^paused,?\s+/i, "")).filter(Boolean))];
  if (!labels.length) return `${n} paused`;
  return `${n} paused (${labels[0]}${labels.length > 1 ? `, +${labels.length - 1} more` : ""})`;
}

function missionDetailLine(m: UiMission, now: number, utc: boolean): Line {
  const known = nowText(m, now, utc);
  const parts: Line[] = [...(known ? [[seg(known)]] : []), verificationText(m, now, utc)];
  if (m.pr && num(m.pr.number) !== null) parts.push([seg(`PR #${m.pr.number} CI ${cleanText(m.pr.ci) || "unknown"}`)]);
  const spend = num(m.spend_today_usd);
  if (spend !== null) parts.push([seg(`${money(spend)} today${m.unpriced_today ? " + unpriced" : ""}`)]);
  else if (m.unpriced_today) parts.push([seg("unpriced use today")]);
  if (m.mode && typeof m.mode === "object") {
    const until = num(m.mode.expires_at);
    parts.push([seg(`lock: ${cleanText(m.mode.mode).replace(/_/g, "-")}${until !== null ? ` until ${when(until, now, utc)}` : ""}`)]);
  }
  const pass = num(m.pass_until);
  if (pass !== null) parts.push([seg(`pass until ${when(pass, now, utc)}`)]);
  const paused = pausedText(m);
  if (paused) parts.push([seg(paused)]);
  const uiEv = arr<UiMissionEvidence>(m.ui_evidence)[0];
  if (uiEv && typeof uiEv === "object") {
    if (uiEv.stale) parts.push([seg("UI: stale", "wait")]);
    else {
      const errs = num(uiEv.console_errors) ?? 0;
      const n5xx = num(uiEv.network_5xx) ?? 0;
      parts.push([seg(`UI: ${errs} err, ${n5xx} 5xx`, errs > 0 || n5xx > 0 ? "bad" : "ok")]);
    }
  }
  const out: Line = [];
  parts.forEach((p, i) => {
    if (i) out.push(seg(" | "));
    out.push(...p);
  });
  return out;
}

interface Block { key: string; lines: Line[] }

const INDENT = "     ";

/** Whether the state offers an action for this item now. */
const offers = (item: UiNeedsCall | UiMission, id: string): boolean => arr<{ id?: unknown }>(item.actions).some((a) => a?.id === id);

/** What one row stands for besides itself (UiNeedsCall.folded). */
function foldedText(c: UiNeedsCall): string {
  const n = num(c.folded) ?? 0;
  if (n <= 0) return "";
  return c.kind === "send_approval" ? `takes the place of ${n} earlier ${n === 1 ? "attempt" : "attempts"}` : `the newest of ${n + 1} alerts about it`;
}

/** s with its middle left out when it takes more than width columns, so its end stays readable. */
function cutMiddle(s: string, width: number): string {
  if (displayWidth(s) <= width) return s;
  const head = cutTo(s, Math.floor((width - 3) / 2));
  const tail = cutTo([...s].reverse().join(""), width - 3 - displayWidth(head));
  return `${head}...${[...tail].reverse().join("")}`;
}

/** A held send on one line. Where its target is cut, the number of a pull request comes first; the commit of a push is at the end. */
function sendLine(s: UiSend, width: number): string {
  const subject = cleanText(s.subject);
  const room = Math.max(40, Math.floor((width - INDENT.length) * 0.6));
  const full = cleanText(s.to);
  const to = displayWidth(full) <= room ? full : cutMiddle(full.replace(/^(.+?) (#\d{1,10})(?= \(| in |$)/, "$2 of $1"), room);
  return `${s.local ? "Where" : "To"}: ${to}${subject ? `. ${s.local ? "What" : "Subject"}: ${subject}` : ""}`;
}

function callBlock(c: UiNeedsCall, sel: boolean, now: number, width: number): Block {
  const word = callWord(c);
  // How many attempts or alerts the row stands for comes before the long texts, which are cut.
  const folded = foldedText(c);
  const attempts = c.kind === "send_approval" && folded ? ` (+${c.folded} earlier ${c.folded === 1 ? "attempt" : "attempts"})` : "";
  const head: Line = [seg(sel ? ">" : " ", "sel"), seg(" "), seg(word.t, word.s), seg(` ${cleanText(c.title) || "Something needs you"}${attempts}`)];
  const mission = cleanText(c.mission_title);
  if (mission) head.push(seg(`  (${mission})`));
  const bits: string[] = [];
  const at = num(c.at);
  if (c.quiet && at !== null) bits.push(`asked ${span(now - at)} ago, its session has done nothing since`);
  if (folded && !attempts) bits.push(folded);
  const detail = c.send && typeof c.send === "object" ? sendLine(c.send, width) : cleanText(c.detail);
  if (detail) bits.push(detail);
  const boundary = cleanText(c.boundary);
  if (boundary) bits.push(`held by ${boundary}`);
  const exp = num(c.expires_at);
  if (exp !== null) bits.push(exp > now ? `waits ${span(exp - now)} more` : "expired");
  if (!bits.length) bits.push(c.kind === "question" ? "No question text was recorded." : "No details were recorded.");
  const lines: Line[] = [head, [seg(INDENT + bits.join(" | "))]];
  if (sel) {
    const keys = c.kind === "send_approval" ? "a approve  d deny  Enter details" : `${offers(c, "dismiss") ? "x dismiss  " : ""}${c.mission_id ? "h mission notes  " : ""}Enter details`;
    lines.push([seg(INDENT + keys)]);
  }
  return { key: `call:${cleanText(String(c.id ?? ""))}`, lines };
}

/**
 * The goals of the team's plan its sessions are shared toward. A title is the one of the version in force, so that
 * version's number stands next to it. A title too long for the width gives way, so that the version stays on the line.
 */
function goalTexts(m: UiMission, width = Infinity): string[] {
  return arr<UiGoal>(m.goals).filter((g) => g && typeof g === "object").map((g) => {
    const has = num(g.version);
    const newer = num(g.newer);
    const version = newer ?? has;
    const which = `${version !== null ? `, version ${version}` : ""}${newer !== null ? ", not delivered yet." : ""}`;
    const title = cleanText(g.title);
    const room = width - displayWidth(`Goal: ${which}`);
    const line = `Goal: ${displayWidth(title) > room ? `${cutTo(title, room - 3).trimEnd()}...` : title}${which}`;
    const agent = newer !== null && has !== null ? ` The agent has version ${has}.` : "";
    return displayWidth(line + agent) > width ? line : line + agent;
  });
}

function missionBlock(m: UiMission, sel: boolean, now: number, utc: boolean, width: number): Block {
  const word = missionWord(m);
  const [title, branch] = [cleanText(m.title) || "Untitled mission", cleanText(m.branch)];
  // Align names a mission without a title of its own after its folder and branch.
  const head: Line = [seg(sel ? ">" : " ", "sel"), seg(" "), seg(word.t, word.s), seg(` ${title}${branch && !title.endsWith(`(${branch})`) ? ` (${branch})` : ""}`)];
  const apps = harnessText(m);
  if (apps) head.push(seg(`  ${apps}`));
  // Beside the team's goal stands what the person asked for; without a goal the details view has it.
  const goals = goalTexts(m, width - INDENT.length);
  if (goals.length && cleanText(m.task)) goals.push(`Task: ${cleanText(m.task)}`);
  const lines: Line[] = [head, [seg(INDENT), ...missionDetailLine(m, now, utc)], ...goals.map((g) => [seg(INDENT + g)])];
  if (sel) {
    const keys = [["handoff", "h handoff"], ["pause", "p pause"], ["resume", "u resume"], ["revoke_pass", "P end pass"], ["pass", "P pass 24h"]] as const;
    const hasAttach = arr<UiMissionLaunch>(m.launches).some((l) => l && l.active && cleanText(l.attach_command));
    lines.push([seg(INDENT + [...keys.filter(([id]) => offers(m, id)).map(([, words]) => words), ...(hasAttach ? ["t attach"] : []), "b relay", "Enter details"].join("  "))]);
  }
  return { key: `mission:${cleanText(String(m.id ?? ""))}`, lines };
}

function receiptBlock(r: UiReceipt, utc: boolean): Block {
  const word = receiptWord(r);
  const at = num(r.at);
  const mission = cleanText(r.mission_title);
  const tail = r.status === "failed" ? " failed" : r.status === "drafted" ? " (draft)" : "";
  return {
    key: `receipt:${cleanText(String(r.id ?? ""))}`,
    lines: [[seg("  "), seg(word.t, word.s), seg(` ${at !== null ? clock(at, utc) : "--:--"}  ${cleanText(r.label) || "Send"} -> ${cleanText(r.target) || "an unknown recipient"}${tail}${mission ? ` (${mission})` : ""}`)]],
  };
}

function resourcesLine(res: UiResources | null | undefined): Line {
  const head = seg("RESOURCES:", "head");
  if (!res || typeof res !== "object") return [head, seg(" not measured yet")];
  const parts: string[] = [];
  const spend = num(res.spend_today_usd);
  const save = num(res.savings_hint_usd);
  if (spend !== null) parts.push(`Today ${money(spend)}${save !== null && save > 0 ? ` (save about ${money(save)})` : ""}`);
  else if (save !== null && save > 0) parts.push(`save about ${money(save)} a day`);
  const free = num(res.disk_free_bytes);
  const pct = num(res.disk_free_pct);
  if (free !== null) parts.push(`disk ${bytes(free)} free${res.disk_low ? " (low)" : ""}`);
  else if (pct !== null) parts.push(`disk ${Math.round(pct)}% free${res.disk_low ? " (low)" : ""}`);
  const reclaim = num(res.reclaimable_bytes);
  if (reclaim !== null && reclaim > 0) parts.push(`${bytes(reclaim)} reclaimable (align clean --preview)`);
  const vms = num(res.idle_vms) ?? 0;
  if (vms > 0) parts.push(`${vms} idle ${vms === 1 ? "VM" : "VMs"}`);
  return [head, seg(` ${parts.length ? parts.join(" | ") : "not measured yet"}`)];
}

/**
 * How many blocks of each section fit in `budget` lines: the selected block first, then one more block per section in
 * turn (below the window, else above it), so every section shows something before any shows more.
 */
function allocate(sizes: number[][], budget: number, sel: { s: number; i: number } | null): { start: number; end: number }[] {
  const win = sizes.map(() => ({ start: 0, end: 0 }));
  let left = budget;
  if (sel && sizes[sel.s] && sel.i >= 0 && sel.i < sizes[sel.s].length) {
    win[sel.s] = { start: sel.i, end: sel.i + 1 };
    left -= sizes[sel.s][sel.i];
  }
  let progress = true;
  while (progress && left > 0) {
    progress = false;
    for (let s = 0; s < sizes.length; s++) {
      const w = win[s];
      const n = sizes[s].length;
      const idx = w.end < n ? w.end : w.start > 0 ? w.start - 1 : -1;
      if (idx < 0) continue;
      const h = sizes[s][idx];
      if (h > left) continue;
      if (idx === w.end) w.end += 1;
      else w.start -= 1;
      left -= h;
      progress = true;
    }
  }
  return win;
}

// The key line: every key when it fits; else the keys that do not depend on the selection (the selected item's own
// keys are on its action line); at the minimum width the fewest.
const KEYS_WIDE = "q quit  j/k move  Enter details  h handoff  c call  p pause  a approve  d deny  x dismiss  t attach  b relay  o open  r refresh  ? help";
const KEYS_FULL = "q quit  j/k move  Enter details  h handoff  c call  p pause  a/d send  x dismiss  t attach  b relay  o open  ? help";
const KEYS_MID = "q quit  j/k move  Enter details  c call  o open  r refresh  ? help";
const KEYS_SHORT = "q quit  j/k move  Enter details  c call  ? help";
const KEYS_VIEW = "Esc back  j/k scroll  q quit";

/** The help view's lines. */
export const TOP_HELP_LINES: readonly string[] = Object.freeze([
  "Keys",
  "  q         quit (also Ctrl+C)",
  "  j k       move down and up (the arrow keys too); scroll in this view",
  "  Enter     details of the selected item, with the commands behind each action",
  "  h         handoff notes of the selected mission",
  "  c         turn On a Call on; or off (that resumes paused work, so it needs your approval)",
  "  p         pause the selected mission's running sessions",
  "  u         resume the selected mission's paused sessions",
  "  P         Mission Pass for 24 hours on the selected mission (needs your approval), or end it;",
  "            it changes something only under a gated lock",
  "  a         approve the selected held send (needs your approval)",
  "  d         deny the selected held send",
  "  x         dismiss the selected alert; a new one shows up here again",
  "  t         attach command for the selected mission's background launch",
  "  b         Baton relay command to hand the selected mission to another harness",
  "  o         open Mission Control in your browser",
  "  r         refresh now",
  "  ?         this help; Esc goes back",
  "",
  "Approvals",
  "  On a Mac with Touch ID set up, the approval window opens and align top waits for your answer.",
  "  Otherwise align top leaves the screen and runs the command for you in this terminal; it asks",
  "  for your approval key, then align top comes back.",
  "",
  "Status words: OK passed or sent; !! failing or needs you; .. waiting, running or not checked.",
  "Commands that clean disks, stop cloud machines or move work run only from your terminal.",
]);

interface Chrome {
  box: Box;
  width: number;
  inner: number;
  color: boolean;
}

function border(c: Chrome, l: string, r: string): string {
  return `${l}${c.box.h.repeat(Math.max(0, c.width - 2))}${r}`;
}

function contentLine(c: Chrome, l: Line): string {
  const f = fitLine(l, c.inner);
  const pad = " ".repeat(Math.max(0, c.inner - lineWidth(f)));
  return `${c.box.v} ${toText(f, c.color)}${pad} ${c.box.v}`;
}

function headerLine(c: Chrome, state: UiStateV1 | null): Line {
  const call = state?.fleet && typeof state.fleet === "object" ? (state.fleet.on_a_call ? "ON" : "OFF") : "unknown";
  const left = seg("ALIGN MISSION CONTROL", "head");
  const right = seg(`[On a Call: ${call}]`, call === "ON" ? "wait" : undefined);
  const gap = Math.max(2, c.inner - displayWidth(left.t) - displayWidth(right.t));
  return [left, seg(" ".repeat(gap)), right];
}

const WORD_STYLE: Readonly<Record<Flash["word"], Style>> = { OK: "ok", "!!": "bad", "..": "wait" };

/** What goes under the header, in order: the client error, the last action's result, the offline banner, warnings. */
function bannerTexts(state: UiStateV1 | null, banner: string | null, flash: Flash | null | undefined): Flash[] {
  const out: Flash[] = [];
  if (banner) out.push({ text: banner, word: "!!" });
  if (flash && cleanText(flash.text)) out.push(flash);
  if (state?.offline === true) out.push({ text: OFFLINE_BANNER, word: "!!" });
  if (state?.fleet && num(state.fleet.afk_since_ts) !== null) {
    out.push({ text: "AFK autopilot active. Run align back when you return.", word: ".." });
  }
  for (const w of arr<string>(state?.warnings)) if (typeof w === "string" && w) out.push({ text: w, word: "!!" });
  return out;
}

function bannerLines(c: Chrome, items: Flash[], max: number): Line[] {
  const out: Line[] = [];
  for (const b of items) {
    if (out.length >= max) break;
    const ws = wrap(b.text, Math.max(1, c.inner - 3), max - out.length);
    const word = WORD_STYLE[b.word] ? b.word : "..";
    ws.forEach((w, i) => out.push(i === 0 ? [seg(word, WORD_STYLE[word]), seg(` ${w}`)] : [seg(`   ${w}`)]));
  }
  return out;
}

interface Section { heading: (w: { start: number; end: number }) => Line; blocks: Block[] }

/** What a section heading adds when the window does not show every item: "showing 2-3 of 5", or "5 not shown". */
function windowNote(w: { start: number; end: number }, n: number): string {
  if (n <= 0 || (w.start <= 0 && w.end >= n)) return "";
  return w.end > w.start ? `  showing ${w.start + 1}-${w.end} of ${n}` : `  ${n} not shown (make the window taller)`;
}

/** What to do next while Align has seen no agent on this computer (ui/state.ts firstSteps), one block each. */
function stepBlocks(steps: UiStep[], width: number): Block[] {
  return steps.map((s, i) => ({
    key: `step:${i}`,
    lines: wrap(`${s.text}${s.command ? ` Run: ${s.command}` : ""}`, Math.max(1, width - INDENT.length)).map((l, n) => [seg(`${n ? "  " : `${i + 1}.`} ${l}`.padStart(l.length + INDENT.length))]),
  }));
}

function sections(state: UiStateV1, sel: Selectable | null, now: number, utc: boolean, width: number): Section[] {
  const calls = arr<UiNeedsCall>(state.needs_call).filter((x) => x && typeof x === "object");
  const missions = arr<UiMission>(state.missions).filter((x) => x && typeof x === "object");
  const receipts = arr<UiReceipt>(state.receipts).filter((x) => x && typeof x === "object");
  const more = Math.max(0, num(state.more_missions) ?? 0);
  const moreCalls = Math.max(0, num(state.more_needs_call) ?? 0);
  // The counts of the badge: questions and held sends, and beside them the alerts, which nobody waits on.
  const waiting = num(state.badge?.needs_call) ?? calls.length;
  const alerts = num(state.badge?.high) ?? 0;
  const isSel = (s: Selectable) => !!sel && sel.kind === s.kind && sel.item === s.item;
  const steps = arr<UiStep>(state.first_steps).filter((s) => s && typeof s === "object" && cleanText(s.text));
  return [
    {
      heading: (w) => [
        seg(`NEEDS YOUR CALL (${waiting})${alerts ? `, ${alerts} ${alerts === 1 ? "alert" : "alerts"}` : ""}`, "head"),
        seg(calls.length ? `${windowNote(w, calls.length)}${moreCalls ? `  ${moreCalls} more not listed` : ""}` : steps.length ? "  no agents yet" : "  nothing waiting"),
      ],
      blocks: calls.map((c) => callBlock(c, isSel({ kind: "call", item: c }), now, width)),
    },
    {
      heading: (w) => [
        seg(`MISSIONS (${missions.length + more})`, "head"),
        seg(missions.length ? `${windowNote(w, missions.length)}${more ? `  ${more} more: align mission list` : ""}` : more ? `  ${more} not listed` : steps.length ? "  what to do first:" : "  none"),
      ],
      blocks: missions.length ? missions.map((m) => missionBlock(m, isSel({ kind: "mission", item: m }), now, utc, width)) : stepBlocks(steps, width),
    },
    {
      heading: (w) => [seg("EXTERNAL RECEIPTS (TODAY)", "head"), seg(receipts.length ? windowNote(w, receipts.length) : "  none yet")],
      blocks: receipts.map((r) => receiptBlock(r, utc)),
    },
  ];
}

/**
 * One line of a sub view made safe like cleanText, but with its spaces kept (help columns, list indents): escape
 * sequences, controls, bidi and zero-width characters removed, dashes made plain, emoji dropped, a tab two spaces.
 */
function cleanLine(l: string): string {
  return replaceEmDashes(stripUnsafeText(l.replace(/\t/g, "  "), false))
    .replace(/[\u2013\u2014\u2015\u2212]/g, "-")
    .replace(EMOJI, "")
    .trimEnd();
}

/**
 * The lines of a sub view (help, notice, handoff), cleaned and fitted to width. A line that fits is kept as it is; a
 * longer one is wrapped, its later lines indented to where its text (or its second column) starts.
 */
function viewBody(view: Exclude<TuiView, { kind: "main" }>, width: number): string[] {
  const raw = view.kind === "help" ? [...TOP_HELP_LINES] : String(view.text ?? "").split(/\r\n|\r|\n/);
  const out: string[] = [];
  for (const l of raw) {
    const line = cleanLine(l);
    if (displayWidth(line) <= width) {
      out.push(line);
      continue;
    }
    // Keep the line's start as it is (its indent, and a first column ended by two spaces when one fits in half the
    // width); wrap what follows, each later line indented to where it starts.
    const lead = Math.min(/^ */.exec(line)?.[0].length ?? 0, 8);
    const column = /^ *\S+(?: \S+)*? {2,}/.exec(line)?.[0].length ?? 0;
    const hang = column > 0 && column <= width / 2 ? column : lead;
    const pieces = wrap(line.slice(hang === column ? column : 0), Math.max(1, width - hang));
    pieces.forEach((w, i) => out.push((i === 0 && hang === column ? line.slice(0, column) : " ".repeat(hang)) + w));
  }
  return out;
}

function viewScroll(view: TuiView): number {
  return view.kind === "handoff" ? view.scroll : view.kind === "main" ? 0 : (view.scroll ?? 0);
}

/**
 * One frame of align top: at most `rows` lines (exactly `rows` at the minimum size and above), each at most `cols`
 * columns wide. Pure. Below TOP_MIN_COLS x TOP_MIN_ROWS it is one "Window too small" line. With color off a frame holds
 * no escape sequence at all.
 */
export function renderFrame(state: UiStateV1 | null, o: FrameOptions): string[] {
  const cols = Math.floor(o.cols);
  const rows = Math.floor(o.rows);
  if (!(cols >= TOP_MIN_COLS) || !(rows >= TOP_MIN_ROWS)) {
    return [fit(`Window too small (need ${TOP_MIN_COLS}x${TOP_MIN_ROWS}).`, Math.max(0, cols || 0))];
  }
  const c: Chrome = { box: BOX[o.charset === "ascii" ? "ascii" : "unicode"], width: cols, inner: cols - 4, color: o.color === true };
  const utc = o.utc === true;
  const lines: string[] = [border(c, c.box.tl, c.box.tr), contentLine(c, headerLine(c, state))];
  const banners = bannerLines(c, bannerTexts(state, o.banner, o.flash), Math.min(BANNER_LINES_MAX, rows - TOP_MIN_ROWS + 2));
  for (const b of banners) lines.push(contentLine(c, b));
  lines.push(border(c, c.box.lj, c.box.rj));
  const sub = o.view && o.view.kind !== "main" ? o.view : null;
  let footer = [KEYS_WIDE, KEYS_FULL, KEYS_MID].find((k) => displayWidth(k) <= cols - 1) ?? KEYS_SHORT;

  if (sub || !state) {
    // The body fills the rows between the separator and the bottom border; the footer is the last row.
    const avail = rows - 2 - lines.length;
    const body = sub ? viewBody(sub, c.inner) : ["Waiting for the background service to answer."];
    const scroll = Math.max(0, Math.min(viewScroll(sub ?? { kind: "main" }), Math.max(0, body.length - avail)));
    const shown = body.slice(scroll, scroll + avail);
    for (const l of shown) lines.push(contentLine(c, [seg(l)]));
    while (lines.length < rows - 2) lines.push(contentLine(c, []));
    lines.push(border(c, c.box.bl, c.box.br));
    if (sub) footer = body.length > avail ? `${KEYS_VIEW}  (lines ${scroll + 1}-${scroll + shown.length} of ${body.length})` : KEYS_VIEW;
    lines.push(toText(fitLine([seg(footer)], cols - 1), false));
    return lines;
  }

  const items = selectableItems(state);
  const sel = o.selected >= 0 && o.selected < items.length ? items[o.selected] : null;
  const secs = sections(state, sel, o.now, utc, c.inner);
  // Fixed lines: top, header, banners, separator, three headings and separators, resources, bottom, footer.
  const budget = rows - (lines.length + 3 * 2 + 3);
  // Items list the NEEDS YOUR CALL entries first, then the missions, as the sections do.
  const calls = items.filter((x) => x.kind === "call").length;
  const selAt = sel ? (sel.kind === "call" ? { s: 0, i: o.selected } : { s: 1, i: o.selected - calls }) : null;
  const wins = allocate(secs.map((s) => s.blocks.map((b) => b.lines.length)), budget, selAt);
  let used = 0;
  secs.forEach((s, i) => {
    lines.push(contentLine(c, s.heading(wins[i])));
    for (const b of s.blocks.slice(wins[i].start, wins[i].end)) {
      for (const l of b.lines) {
        if (used >= budget) break;
        lines.push(contentLine(c, l));
        used += 1;
      }
    }
    lines.push(border(c, c.box.lj, c.box.rj));
  });
  lines.push(contentLine(c, resourcesLine(state.resources)));
  while (lines.length < rows - 2) {
    // Fill the box above RESOURCES so the bottom border sits on the second last row.
    lines.splice(lines.length - 2, 0, contentLine(c, []));
  }
  lines.push(border(c, c.box.bl, c.box.br));
  lines.push(toText(fitLine([seg(footer)], cols - 1), false));
  return lines;
}

/**
 * One snapshot of the state for `--once` or a pipe: the same sections with every item, no selection, no key line, no
 * filler, and never an escape sequence. Lines end with "\n".
 */
export function renderSnapshot(state: UiStateV1, o: { cols: number; charset: "unicode" | "ascii"; now: number; utc?: boolean; banner?: string | null }): string {
  const cols = Math.max(TOP_MIN_COLS, Math.min(240, Math.floor(o.cols) || 80));
  const c: Chrome = { box: BOX[o.charset === "ascii" ? "ascii" : "unicode"], width: cols, inner: cols - 4, color: false };
  const utc = o.utc === true;
  const lines: string[] = [border(c, c.box.tl, c.box.tr), contentLine(c, headerLine(c, state))];
  for (const b of bannerLines(c, bannerTexts(state, o.banner ?? null, null), 12)) lines.push(contentLine(c, b));
  lines.push(border(c, c.box.lj, c.box.rj));
  for (const s of sections(state, null, o.now, utc, c.inner)) {
    lines.push(contentLine(c, s.heading({ start: 0, end: s.blocks.length })));
    for (const b of s.blocks) for (const l of b.lines) lines.push(contentLine(c, l));
    lines.push(border(c, c.box.lj, c.box.rj));
  }
  lines.push(contentLine(c, resourcesLine(state.resources)));
  lines.push(border(c, c.box.bl, c.box.br));
  return `${lines.join("\n")}\n`;
}

// ---- Details --------------------------------------------------------------------------------------------------------

function actionLines(actions: unknown): string[] {
  const out: string[] = [];
  for (const a of arr<{ label?: unknown; command?: unknown; relaxing?: unknown }>(actions)) {
    if (!a || typeof a !== "object") continue;
    const label = cleanText(a.label);
    const command = cleanText(a.command);
    if (!label) continue;
    out.push(`  ${label}${a.relaxing === true ? " (needs your approval)" : ""}${command ? `: ${command}` : ""}`);
  }
  return out;
}

/** The text of the details view for an item (Enter). */
export function detailsText(item: Selectable, now: number, utc = false): string {
  const out: string[] = [];
  if (item.kind === "call") {
    const c = item.item;
    const kind = c.kind === "send_approval" ? "Held send" : c.kind === "question" ? "Question" : "Alert";
    out.push(`${kind}: ${cleanText(c.title)}`);
    if (cleanText(c.mission_title)) out.push(`Mission: ${cleanText(c.mission_title)}`);
    if (c.send && typeof c.send === "object") {
      // All of what the person is asked to approve, its lines kept (viewBody cleans and wraps each).
      out.push(`${c.send.local ? "Where" : "To"}: ${cleanText(c.send.to)}`);
      if (cleanText(c.send.subject)) out.push(`${c.send.local ? "What" : "Subject"}: ${cleanText(c.send.subject)}`);
      if (cleanText(c.send.text)) out.push(c.send.local ? "In full:" : "What it sends:", ...String(c.send.text).split(/\r\n|\r|\n/).map((l) => `  ${l}`));
      if (cleanText(c.send.note)) out.push(cleanText(c.send.note));
    } else if (cleanText(c.detail)) out.push(cleanText(c.detail));
    if (cleanText(c.boundary)) out.push(`Held by ${cleanText(c.boundary)}`);
    const at = num(c.at);
    if (at !== null) out.push(`Since: ${when(at, now, utc)}${c.quiet ? ". Its session has done nothing after that." : ""}`);
    const exp = num(c.expires_at);
    if (exp !== null) out.push(exp > now ? `Waits until ${when(exp, now, utc)} (${span(exp - now)} more), then expires.` : "Expired.");
    const folded = foldedText(c);
    if (folded) out.push(c.kind === "send_approval" ? `It ${folded}. All of them: align sent --pending` : `This is ${folded}.`);
    const acts = actionLines(c.actions);
    if (acts.length) out.push("", "Actions:", ...acts);
    if (c.kind === "send_approval") out.push("", "Keys: a approve, d deny.");
    else if (offers(c, "dismiss")) out.push("", "Key: x dismiss.");
    return out.join("\n");
  }
  const m = item.item;
  out.push(`Mission: ${cleanText(m.title)}`);
  if (cleanText(m.task)) out.push(`Task: ${cleanText(m.task)}`);
  goalTexts(m).forEach((g, i) => out.push(g, ...(cleanText(m.goals[i].url) ? [`  ${cleanText(m.goals[i].url)}`] : [])));
  out.push(`Id: ${cleanText(m.id)}`);
  const repo = cleanText(m.repo);
  const branch = cleanText(m.branch);
  if (repo || branch) out.push(`Folder: ${repo || "unknown"}${branch ? ` on ${branch}` : ""}`);
  out.push(`Status: ${nowText(m, now, utc) ?? (cleanText(m.status).replace(/_/g, " ") || "unknown")}`);
  const hs = arr<UiMission["harnesses"][number]>(m.harnesses).filter((h) => h && typeof h === "object");
  if (hs.length) out.push(`Coding apps: ${hs.map((h) => `${cleanText(h.label)}${cleanText(h.model) ? ` ${cleanText(h.model)}` : ""}`).join(", ")}`);
  const v = m.verification;
  if (v && typeof v === "object") {
    const words = verificationText(m, now, utc).map((x) => x.t).join("");
    out.push(`Check: ${words}${cleanText(v.tally) ? ` (${cleanText(v.tally)})` : ""}`);
  }
  for (const ev of arr<UiMissionEvidence>(m.ui_evidence)) {
    if (!ev || typeof ev !== "object") continue;
    const lane = cleanText(ev.lane_id);
    const sum = cleanText(ev.summary);
    const diff = cleanText(ev.diff_stat);
    if (sum) out.push(`UI check${lane ? ` (${lane})` : ""}: ${sum}${diff ? ` (${diff})` : ""}${ev.screenshot_url ? " [screenshot saved]" : ""}`);
  }
  const missionRemote = cleanText(m.remote_url);
  if (missionRemote) out.push(`Remote Control: ${missionRemote}`);
  for (const l of arr<UiMissionLaunch>(m.launches)) {
    if (!l || typeof l !== "object") continue;
    const mode = cleanText(l.exec_mode) || "interactive";
    const label = cleanText(l.label) || cleanText(l.harness) || "harness";
    const recipe = cleanText(l.recipe);
    const attach = cleanText(l.attach_command);
    const launchRemote = l.active ? cleanText(l.remote_url) : "";
    out.push(`Launch (${mode}, ${l.active ? "running" : "ended"}): ${label}${recipe ? ` [${recipe}]` : ""}${attach ? ` - ${attach}` : ""}`);
    if (launchRemote && launchRemote !== missionRemote) out.push(`  Remote Control: ${launchRemote}`);
  }
  if (m.pr && num(m.pr.number) !== null) out.push(`Pull request: #${m.pr.number}, CI ${cleanText(m.pr.ci) || "unknown"}`);
  const spend = num(m.spend_today_usd);
  if (spend !== null || m.unpriced_today) out.push(`Spend today: ${spend !== null ? `about ${money(spend)} (estimated)` : "not priced"}${m.unpriced_today && spend !== null ? ", plus unpriced use" : ""}`);
  if (m.mode && typeof m.mode === "object") {
    const until = num(m.mode.expires_at);
    out.push(`Lock: ${cleanText(m.mode.mode).replace(/_/g, "-")}, set by ${m.mode.human ? "you" : "an agent or Align"}${until !== null ? `, until ${when(until, now, utc)}` : ""}`);
  }
  const pass = num(m.pass_until);
  if (pass !== null) out.push(`Mission Pass until ${when(pass, now, utc)}`);
  const held = num(m.paused_sessions) ?? 0;
  out.push(`Sessions: ${num(m.live_sessions) ?? 0} in the last 24 hours${held ? `, ${held} paused` : ""}`);
  for (const p of arr<UiMission["paused"][number]>(m.paused)) {
    if (!p || typeof p !== "object") continue;
    const at = num(p.at);
    out.push(`  ${cleanText(p.harness) || "A session"} ${cleanText(p.session)}: ${cleanText(p.paused_by_label) || "paused"}${at !== null ? ` at ${when(at, now, utc)}` : ""}${cleanText(p.note) ? `. ${cleanText(p.note)}` : ""}`);
    if (cleanText(p.resume)) out.push(`    To let it go on, run in your terminal: ${cleanText(p.resume)}`);
  }
  if (cleanText(m.log_only)) out.push(cleanText(m.log_only));
  const attention = arr<string>(m.attention).map(cleanText).filter(Boolean);
  if (attention.length) out.push("", "Needs attention:", ...attention.map((a) => `  ${a}`));
  const acts = actionLines(m.actions);
  if (acts.length) out.push("", "Actions:", ...acts);
  return out.join("\n");
}

// ---- Arguments ------------------------------------------------------------------------------------------------------

export interface TopFlags { once: boolean; json: boolean; intervalMs: number; ascii: boolean; noColor: boolean; offline: boolean }

/** The options of `align top`, or the usage error. */
export function parseTopArgs(argv: readonly string[]): TopFlags | { usage: string } {
  const f: TopFlags = { once: false, json: false, intervalMs: TOP_INTERVAL_DEFAULT_MS, ascii: false, noColor: false, offline: false };
  const seen = new Set<string>();
  const shown = (a: string) => a.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 40);
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    const eq = a.indexOf("=");
    const name = a.startsWith("--") && eq > 2 ? a.slice(0, eq) : a;
    if (seen.has(name)) return { usage: `${shown(name)} was given twice.` };
    seen.add(name);
    if (eq > 2 && name !== "--interval") {
      return { usage: ["--once", "--json", "--ascii", "--no-color", "--offline"].includes(name) ? `${name} takes no value.` : `Unknown option ${shown(a)}.` };
    }
    switch (name) {
      case "--once": f.once = true; break;
      case "--json": f.json = true; break;
      case "--ascii": f.ascii = true; break;
      case "--no-color": f.noColor = true; break;
      case "--offline": f.offline = true; break;
      case "--interval": {
        const v = eq > 2 ? a.slice(eq + 1) : argv[++i];
        const m = typeof v === "string" ? /^(\d+(?:\.\d+)?)(ms|s)?$/.exec(v) : null;
        const ms = m ? Number(m[1]) * (m[2] === "ms" ? 1 : 1000) : NaN;
        if (!(ms >= TOP_INTERVAL_MIN_MS && ms <= TOP_INTERVAL_MAX_MS)) return { usage: "--interval takes a time from 0.5s to 3600s, for example --interval 2s." };
        f.intervalMs = Math.round(ms);
        break;
      }
      default:
        return { usage: a.startsWith("-") ? `Unknown option ${shown(a)}.` : `align top takes no arguments (got ${shown(a)}).` };
    }
  }
  return f;
}

/** Unicode boxes when the terminal says it reads UTF-8 (or is Windows Terminal), else ASCII. */
export function charsetFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, ascii = false): "unicode" | "ascii" {
  if (ascii || env.TERM === "dumb") return "ascii";
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  if (/utf-?8/i.test(locale)) return "unicode";
  if (platform === "win32" && (env.WT_SESSION || env.TERM_PROGRAM)) return "unicode";
  return platform === "darwin" && !locale ? "unicode" : "ascii";
}

/** Color is on in a terminal unless --no-color, NO_COLOR (any value) or TERM=dumb. */
export function colorFor(env: NodeJS.ProcessEnv, noColor: boolean, tty: boolean): boolean {
  return tty && !noColor && !env.NO_COLOR && env.TERM !== "dumb";
}

// ---- Errors from the service ----------------------------------------------------------------------------------------

/** Whether a client error means align-d is not there (ENOENT, ECONNREFUSED, or a failed D40 pipe proof). */
export function isServiceDown(err: unknown): boolean {
  const e = err as { code?: unknown; proof?: unknown } | null;
  return !!e && typeof e === "object" && (SERVICE_DOWN_CODES.has(String(e.code)) || e.proof !== undefined);
}

/** One plain sentence for a client error: the B7 not-running text, that the service is slow, or the error's own words. */
export function clientErrorText(err: unknown): string {
  if (isServiceDown(err)) return SERVICE_DOWN_TEXT;
  if ((err as { code?: unknown } | null)?.code === "ETIMEDOUT") return SERVICE_SLOW_TEXT;
  const t = cleanText((err as Error)?.message ?? "");
  return t ? (t.length > 600 ? `${t.slice(0, 597)}...` : t) : "Align could not reach its background service.";
}

/** The sentence for a reply that is not a 200 state. */
function replyErrorText(status: number, json: unknown): string {
  if (status === 404) return NO_UI_TEXT;
  if (status === 503) return STOPPING_TEXT;
  if (status === 200) return BAD_STATE_TEXT;
  const e = cleanText((json as { error?: unknown; message?: unknown } | null)?.message ?? (json as { error?: unknown } | null)?.error);
  return `The Align background service answered ${status}${e ? `: ${e}` : "."}`;
}

/** Whether a reply body is a UiStateV1 this version can draw. */
export function isUiState(v: unknown): v is UiStateV1 {
  const s = v as UiStateV1 | null;
  return !!s && typeof s === "object" && s.v === 1 && Array.isArray(s.needs_call) && Array.isArray(s.missions) && Array.isArray(s.receipts)
    && !!s.fleet && typeof s.fleet === "object";
}

class StateError extends Error {}

// ---- The program ----------------------------------------------------------------------------------------------------

/** The input side align top uses: process.stdin fits. */
export interface TopInput {
  isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
  on(event: "data", fn: (chunk: Buffer | string) => void): unknown;
  off(event: "data", fn: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/** The output side align top uses: process.stdout fits. */
export interface TopOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(text: string): unknown;
  on?(event: "resize", fn: () => void): unknown;
  off?(event: "resize", fn: () => void): unknown;
}

/** Where align top hears signals and process exit: process fits. */
export interface TopSignals {
  on(event: string, fn: (...args: unknown[]) => void): unknown;
  off(event: string, fn: (...args: unknown[]) => void): unknown;
}

export interface TopDeps {
  client: UiClient;
  stdin: TopInput;
  stdout: TopOutput;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  now(): number;
  /** Run one Mission Control CLI command in this process (mc-cli.ts mcCommand); the words after `align`. */
  runCli(argv: string[]): Promise<number>;
  /** Open Mission Control in the browser (POST /ui/open, then the opener with the launch file, D43); what to show. */
  openUi(): Promise<string>;
  /** --offline: the state read from the ledger, or null when there is none. */
  offline?: () => UiStateV1 | null;
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
  /** Where errors and usage go (default: nowhere). */
  err?: (text: string) => void;
  /** Signals and process exit (default: none are listened to). */
  signals?: TopSignals;
  /** Called after the terminal is given back on SIGINT, SIGTERM or SIGBREAK, with 130 or 143 (production: process.exit). */
  exit?: (code: number) => void;
}

const ENTER_SCREEN = "\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J";
const LEAVE_SCREEN = "\x1b[?25h\x1b[?1049l";
const BEL = "\x07";

type Key = "q" | "j" | "k" | "up" | "down" | "enter" | "esc" | "h" | "c" | "p" | "u" | "P" | "a" | "d" | "x" | "o" | "r" | "t" | "b" | "?" | "ctrl-c" | "other";

/** The keys in one chunk of raw input. */
export function parseKeys(chunk: Buffer | string): Key[] {
  const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const out: Key[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\x1b") {
      const next = s[i + 1];
      if (next === "[" || next === "O") {
        let j = i + 2;
        while (j < s.length && !/[@-~]/.test(s[j])) j++;
        const final = s[j];
        out.push(final === "A" ? "up" : final === "B" ? "down" : "other");
        i = j;
      } else out.push("esc");
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      out.push("enter");
      if (ch === "\r" && s[i + 1] === "\n") i++;
    }
    else if (ch === "\x03") out.push("ctrl-c");
    else if ("qjkhcpuPadxortb?".includes(ch)) out.push(ch as Key);
    else out.push("other");
  }
  return out;
}

/** The argv of a 409 reply when align top may run it in this process: RUNNABLE command, plain words only. */
function runnableArgv(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > ARGV_MAX) return null;
  if (!v.every((w) => typeof w === "string" && w.length >= 1 && w.length <= ARGV_WORD_MAX && !/[\u0000-\u001f\u007f-\u009f]/.test(w))) return null;
  return RUNNABLE.has(v[0]) ? [...(v as string[])] : null;
}

/**
 * The command line for the words after `align`, quoted the way ui/confirm.ts commandText quotes them (that module reads
 * the ledger, so align top does not load it). align top prints this, never the reply's own command text, before it runs
 * an argv: what the person reads is what runs.
 */
export function argvCommandText(argv: readonly string[]): string {
  return ["align", ...argv.map((s) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`))].join(" ");
}

/** Which argv a key may run in this process when align-d answers 409: only the loosening that key asked for. */
type ArgvCheck = (argv: readonly string[]) => boolean;
const NOTHING_RUNS: ArgvCheck = () => false;
const sameWords = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((w, i) => w === b[i]);
/** A Mission Pass length the /ui pass route can ask for (ui/confirm.ts terminalCommand: 1h to 24h). */
const PASS_HOURS = /^(?:[1-9]|1[0-9]|2[0-4])h$/;

/**
 * `align top` (see the top of this file). Returns the exit code: 0 after q or a printed snapshot, 1 when the state
 * could not be read for --once or --json (the reason goes to deps.err) or on an error in the terminal, 2 for a usage
 * error, 130 after Ctrl+C or SIGINT, 143 after SIGTERM.
 */
export async function runTop(argv: readonly string[], deps: TopDeps): Promise<number> {
  const err = (t: string) => deps.err?.(t);
  const flags = parseTopArgs(argv);
  if ("usage" in flags) {
    err(`align top: ${flags.usage}\n${TOP_USAGE}\n`);
    return 2;
  }
  const readState = async (): Promise<UiStateV1> => {
    if (flags.offline) {
      const s = deps.offline?.() ?? null;
      if (!s) throw new StateError(NO_SAVED_STATE_TEXT);
      return s;
    }
    const r = await deps.client.get("/ui/state");
    if (r.status !== 200 || !isUiState(r.json)) throw new StateError(replyErrorText(r.status, r.json));
    return r.json;
  };
  const errorText = (e: unknown): string => (e instanceof StateError ? e.message : clientErrorText(e));

  if (flags.json || flags.once || !(deps.stdout.isTTY && deps.stdin.isTTY && typeof deps.stdin.setRawMode === "function")) {
    let state: UiStateV1;
    try {
      state = await readState();
    } catch (e) {
      err(`align: ${errorText(e)}\n`);
      return 1;
    }
    if (flags.json) deps.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
    else deps.stdout.write(renderSnapshot(state, { cols: deps.stdout.columns || 80, charset: charsetFor(deps.env, deps.platform, flags.ascii), now: deps.now() }));
    return 0;
  }
  return interactive(flags, deps, readState, errorText);
}

function interactive(flags: TopFlags, deps: TopDeps, readState: () => Promise<UiStateV1>, errorText: (e: unknown) => string): Promise<number> {
  const { stdin, stdout } = deps;
  const charset = charsetFor(deps.env, deps.platform, flags.ascii);
  const color = colorFor(deps.env, flags.noColor, true);
  const retryText = `Retrying every ${flags.intervalMs / 1000}s.`;

  let state: UiStateV1 | null = null;
  let banner: string | null = null;
  let view: TuiView = { kind: "main" };
  let selKey: string | null = null;
  let selIndex = 0;
  let flash: (Flash & { until: number }) | null = null;
  let lastFrame = "";
  let lastBadge: { needs_call: number; high: number } | null = null;
  let fetching = false;
  let acting = false;
  let suspended = false;
  let active = false;
  let done = false;
  let waiting: { id: string; until: number } | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  let resolveRun: (code: number) => void = () => {};
  const result = new Promise<number>((resolve) => (resolveRun = resolve));

  let codesOff: () => void = () => {};
  const enter = () => {
    codesOff = allowTerminalCodes();
    stdout.write(ENTER_SCREEN);
    stdin.setRawMode?.(true);
    stdin.resume();
    active = true;
    lastFrame = "";
  };
  const leave = () => {
    if (!active) return;
    active = false;
    try {
      stdout.write(LEAVE_SCREEN);
    } catch {
      /* the terminal is gone; raw mode below still matters */
    }
    codesOff();
    try {
      stdin.setRawMode?.(false);
    } catch {
      /* not a terminal any more */
    }
    try {
      stdin.pause();
    } catch {
      /* closed */
    }
  };

  const items = () => selectableItems(state);
  const syncSelection = () => {
    const list = items();
    if (!list.length) {
      selIndex = 0;
      return;
    }
    const at = selKey ? list.findIndex((s) => selectableKey(s) === selKey) : -1;
    selIndex = at >= 0 ? at : Math.max(0, Math.min(selIndex, list.length - 1));
    selKey = selectableKey(list[selIndex]);
  };
  const selected = (): Selectable | null => {
    const list = items();
    return selIndex >= 0 && selIndex < list.length ? list[selIndex] : null;
  };

  const draw = (force = false) => {
    if (!active || done) return;
    const now = deps.now();
    if (flash && now >= flash.until) flash = null;
    // A terminal that does not report its size (0 or missing) is taken as 80x24.
    const cols = Math.floor(stdout.columns || 80);
    const rows = Math.floor(stdout.rows || 24);
    const frame = renderFrame(state, { cols, rows, charset, color, now, selected: selIndex, view, banner, flash });
    const text = frame.join("\n");
    if (!force && text === lastFrame) return;
    lastFrame = text;
    const plainWidth = (l: string) => displayWidth(l.replace(/\x1b\[[0-9;]*m/g, ""));
    const body = frame.map((l, i) => (i < frame.length - 1 && plainWidth(l) >= cols ? l : `${l}\x1b[K`)).join("\r\n");
    stdout.write(`\x1b[H${body}\x1b[J`);
  };

  const say = (text: string, word: Flash["word"] = "..") => {
    flash = { text, word, until: deps.now() + FLASH_MS };
  };

  const finish = (code: number, error?: unknown) => {
    if (done) return;
    done = true;
    if (timer !== null) deps.clearInterval(timer);
    stdin.off("data", onData);
    stdout.off?.("resize", onResize);
    for (const [sig, fn] of handlers) deps.signals?.off(sig, fn);
    leave();
    if (error !== undefined) deps.err?.(`align top: ${cleanText((error as Error)?.message ?? String(error)) || "an error stopped align top"}\n`);
    resolveRun(code);
  };
  /** Run fn; an error in it ends align top with the terminal given back. */
  const guard = <A extends unknown[]>(fn: (...a: A) => unknown) => (...a: A): void => {
    try {
      const r = fn(...a);
      if (r && typeof (r as Promise<unknown>).then === "function") (r as Promise<unknown>).catch((e) => finish(1, e));
    } catch (e) {
      finish(1, e);
    }
  };

  const checkBell = (s: UiStateV1) => {
    const b = s.badge && typeof s.badge === "object" ? { needs_call: num(s.badge.needs_call) ?? 0, high: num(s.badge.high) ?? 0 } : null;
    if (b && lastBadge && (b.needs_call > lastBadge.needs_call || b.high > lastBadge.high)) stdout.write(BEL);
    if (b) lastBadge = b;
  };

  const refresh = async (): Promise<void> => {
    if (done || suspended || fetching) return;
    fetching = true;
    try {
      const s = await readState();
      if (done) return;
      state = s;
      banner = null;
      checkBell(s);
    } catch (e) {
      banner = `${errorText(e)} ${flags.offline ? "" : retryText}`.trim();
    } finally {
      fetching = false;
    }
    if (waiting && !flags.offline) await checkConfirm();
    syncSelection();
    draw();
  };

  const checkConfirm = async (): Promise<void> => {
    const w = waiting;
    if (!w) return;
    try {
      const r = await deps.client.get(`/ui/confirm/${w.id}`);
      const status = (r.json as { status?: unknown } | null)?.status;
      if (r.status === 200 && status === "waiting") {
        if (deps.now() > w.until) {
          waiting = null;
          say("Still no answer in the approval window. Answer it, then press r.");
        }
        return;
      }
      waiting = null;
      const msg = cleanText((r.json as { message?: unknown } | null)?.message);
      say(msg || (status === "approved" ? "Approved." : "Nothing changed."), status === "approved" ? "OK" : "!!");
    } catch (e) {
      say(errorText(e), "!!");
    }
  };

  /** Leave the screen, run the CLI command in this process, take the screen back. */
  const runCommand = async (argv: string[], command: string, message: string): Promise<void> => {
    suspended = true;
    // The command reads the terminal itself (the approval key); its keys must not reach align top.
    stdin.off("data", onData);
    leave();
    try {
      stdout.write(`${message ? `${message}\n` : ""}Running: ${command}\n`);
    } catch {
      /* the command still runs */
    }
    let code = 1;
    try {
      code = await deps.runCli(argv);
    } catch (e) {
      deps.err?.(`align top: ${clientErrorText(e)}\n`);
      code = 1;
    }
    if (done) return;
    stdin.on("data", onData);
    enter();
    suspended = false;
    if (code === 0) say(`Done: ${command}`, "OK");
    else say(`${command} did not finish (exit code ${code}). Its message is in your terminal after you quit.`, "!!");
    draw(true);
    await refresh();
  };

  // A 409's argv runs in this process only when it is the loosening the pressed key asked for, for the selected item
  // (`allow`). Anything else, from an align-d that changed or from a program answering on its socket in its place, is
  // shown as text for the person to read and type, never run.
  const handleReply = async (r: { status: number; json: any }, allow: ArgvCheck): Promise<void> => {
    const j = (r.json && typeof r.json === "object" ? r.json : {}) as Record<string, unknown>;
    const message = cleanText(j.message);
    if (r.status === 200) {
      say(cleanText(j.summary) || "Done.", "OK");
      await refresh();
      return;
    }
    if (r.status === 202 && typeof j.pending === "string" && CONFIRM_ID.test(j.pending)) {
      waiting = { id: j.pending, until: deps.now() + CONFIRM_WAIT_MS };
      say(message || TOUCH_ID_WAIT_TEXT);
      draw();
      return;
    }
    if (r.status === 409) {
      const argv = runnableArgv(j.argv);
      if (argv && allow(argv)) {
        await runCommand(argv, argvCommandText(argv), message);
        return;
      }
      const command = cleanText(j.command);
      if (command) {
        say(`${message ? `${message} ` : ""}Run in your terminal: ${command}`);
        draw();
        return;
      }
    }
    say(message || cleanText(j.error) || `The background service answered ${r.status}.`, "!!");
    draw();
  };

  const act = async (fn: () => Promise<{ status: number; json: any }>, allow: ArgvCheck = NOTHING_RUNS): Promise<void> => {
    if (flags.offline) {
      say(ACTIONS_OFF_TEXT);
      draw();
      return;
    }
    if (acting) {
      say("Wait for the last action to finish.");
      draw();
      return;
    }
    if (waiting) {
      say("An approval window is still waiting for your answer.");
      draw();
      return;
    }
    acting = true;
    try {
      await handleReply(await fn(), allow);
    } catch (e) {
      say(clientErrorText(e), "!!");
      draw();
    } finally {
      acting = false;
    }
  };

  const selectedMission = (): { id: string; pass: boolean } | null => {
    const s = selected();
    if (s?.kind === "mission" && MISSION_ID.test(String(s.item.id))) return { id: s.item.id, pass: num(s.item.pass_until) !== null };
    if (s?.kind === "call" && typeof s.item.mission_id === "string" && MISSION_ID.test(s.item.mission_id)) {
      const m = arr<UiMission>(state?.missions).find((x) => x?.id === s.item.mission_id);
      return { id: s.item.mission_id, pass: m ? num(m.pass_until) !== null : false };
    }
    return null;
  };
  const selectedSend = (): string | null => {
    const s = selected();
    return s?.kind === "call" && s.item.kind === "send_approval" && ACTION_ID.test(String(s.item.id)) ? s.item.id : null;
  };
  const needs = (what: string) => {
    say(`Select ${what} first (j and k move).`);
    draw();
  };

  const onKey = async (k: Key): Promise<void> => {
    if (suspended) return;
    if (k === "q" || k === "ctrl-c") return finish(k === "ctrl-c" ? 130 : 0);
    flash = null;
    const sub = view.kind !== "main";
    switch (k) {
      case "esc":
        view = { kind: "main" };
        break;
      case "j":
      case "down":
      case "k":
      case "up": {
        const step = k === "j" || k === "down" ? 1 : -1;
        if (sub) {
          if (view.kind === "handoff") view = { ...view, scroll: Math.max(0, view.scroll + step) };
          else if (view.kind === "help" || view.kind === "notice") view = { ...view, scroll: Math.max(0, (view.scroll ?? 0) + step) };
        } else {
          const list = items();
          if (list.length) {
            selIndex = Math.max(0, Math.min(list.length - 1, selIndex + step));
            selKey = selectableKey(list[selIndex]);
          }
        }
        break;
      }
      case "enter": {
        if (sub) {
          view = { kind: "main" };
          break;
        }
        const s = selected();
        if (!s) return needs("an item");
        view = { kind: "notice", text: detailsText(s, deps.now()), scroll: 0 };
        break;
      }
      case "?":
        view = view.kind === "help" ? { kind: "main" } : { kind: "help", scroll: 0 };
        break;
      case "r":
        await refresh();
        return;
      case "h": {
        if (view.kind === "handoff") {
          view = { kind: "main" };
          break;
        }
        if (flags.offline) {
          say(ACTIONS_OFF_TEXT);
          break;
        }
        const m = selectedMission();
        if (!m) return needs("a mission");
        try {
          const r = await deps.client.get(`/ui/mission/${m.id}/handoff`);
          const md = (r.json as { md?: unknown } | null)?.md;
          if (r.status === 200 && typeof md === "string") view = { kind: "handoff", missionId: m.id, text: md, scroll: 0 };
          else say(cleanText((r.json as { error?: unknown } | null)?.error) || "This mission has no handoff notes yet.");
        } catch (e) {
          say(clientErrorText(e), "!!");
        }
        break;
      }
      case "c": {
        if (!state) {
          say("Wait for the background service to answer.");
          break;
        }
        const on = !state.fleet.on_a_call;
        return act(() => deps.client.post("/ui/fleet/call", { on }), on ? NOTHING_RUNS : (a) => sameWords(a, ["fleet", "call", "off"]));
      }
      case "p":
      case "u": {
        const m = selectedMission();
        if (!m) return needs("a mission");
        return act(() => deps.client.post(`/ui/mission/${m.id}/${k === "p" ? "pause" : "resume"}`, {}));
      }
      case "x": {
        const s = selected();
        if (s?.kind !== "call" || !offers(s.item, "dismiss")) return needs("an alert");
        const { kind, id } = s.item;
        return act(() => deps.client.post("/ui/dismiss", { kind, id }));
      }
      case "P": {
        const m = selectedMission();
        if (!m) return needs("a mission");
        const shown = arr<UiMission>(state?.missions).find((x) => x?.id === m.id);
        if (shown && !offers(shown, "pass") && !offers(shown, "revoke_pass")) {
          say(NO_GATE_TEXT);
          break;
        }
        return act(
          () => deps.client.post(`/ui/mission/${m.id}/pass`, { hours: m.pass ? 0 : 24 }),
          m.pass ? NOTHING_RUNS : (a) => a.length === 4 && sameWords(a.slice(0, 3), ["mission", "pass", m.id]) && PASS_HOURS.test(a[3]),
        );
      }
      case "a":
      case "d": {
        const id = selectedSend();
        if (!id) return needs("a held send");
        return act(
          () => deps.client.post(`/ui/action/${id}/decision`, { decision: k === "a" ? "approve" : "deny" }),
          k === "a" ? (a) => sameWords(a, ["approve-action", id]) : NOTHING_RUNS,
        );
      }
      case "t": {
        const m = selectedMission();
        if (!m) return needs("a mission");
        const shown = arr<UiMission>(state?.missions).find((x) => x?.id === m.id);
        const launch = arr<UiMissionLaunch>(shown?.launches).find((l) => l && l.active && cleanText(l.attach_command))
          ?? arr<UiMissionLaunch>(shown?.launches).find((l) => l && l.active);
        if (!launch) {
          say(`No active background launch on ${cleanText(shown?.title) || m.id}. Start one with: align go fix --mission ${m.id}`);
          break;
        }
        const cmd = cleanText(launch.attach_command) || `align attach ${cleanText(launch.launch_id) || m.id}`;
        view = {
          kind: "notice",
          text: [
            `Attach to background launch (${cleanText(launch.label) || cleanText(launch.harness)}, ${cleanText(launch.exec_mode)})`,
            `Mission: ${cleanText(shown?.title) || m.id} (${m.id})`,
            ...(cleanText(launch.bg_handle) ? [`Handle: ${cleanText(launch.bg_handle)}`] : []),
            ...(cleanText(launch.lane_id) ? [`Lane: ${cleanText(launch.lane_id)}`] : []),
            "",
            "Run in your terminal:",
            `  ${cmd}`,
          ].join("\n"),
          scroll: 0,
        };
        break;
      }
      case "b": {
        const m = selectedMission();
        if (!m) return needs("a mission");
        const shown = arr<UiMission>(state?.missions).find((x) => x?.id === m.id);
        const activeHarness = arr<UiMissionLaunch>(shown?.launches).find((l) => l && l.active)?.harness
          ?? arr<UiMission["harnesses"][number]>(shown?.harnesses).find((h) => h && h.live)?.harness
          ?? arr<UiMission["harnesses"][number]>(shown?.harnesses)[0]?.harness
          ?? "";
        const target = activeHarness === "claude-code" ? "codex" : activeHarness === "codex" ? "claude" : "codex";
        const currentLabel = activeHarness === "claude-code" ? "Claude Code" : activeHarness === "codex" ? "Codex" : "none recorded";
        view = {
          kind: "notice",
          text: [
            "Pass Baton relay to another harness",
            `Mission: ${cleanText(shown?.title) || m.id} (${m.id})`,
            `Current harness: ${currentLabel}`,
            "Transfers the verified handoff packet and lane worktree without two harnesses editing at once.",
            "",
            "Run in your terminal:",
            `  align relay ${m.id} --to ${target}`,
          ].join("\n"),
          scroll: 0,
        };
        break;
      }
      case "o": {
        if (flags.offline) {
          say(ACTIONS_OFF_TEXT);
          break;
        }
        if (acting) {
          say("Wait for the last action to finish.");
          break;
        }
        acting = true;
        try {
          view = { kind: "notice", text: await deps.openUi(), scroll: 0 };
        } catch (e) {
          say(clientErrorText(e), "!!");
        } finally {
          acting = false;
        }
        break;
      }
      default:
        return;
    }
    draw();
  };

  const onData = guard(async (chunk: Buffer | string) => {
    for (const k of parseKeys(chunk)) {
      if (done) return;
      await onKey(k);
    }
  });
  const onResize = guard(() => draw(true));
  const onSignal = (sig: string) => () => {
    const code = sig === "SIGTERM" ? 143 : 130;
    finish(code);
    deps.exit?.(code);
  };
  const handlers: [string, (...a: unknown[]) => void][] = [
    ["SIGINT", onSignal("SIGINT")],
    ["SIGTERM", onSignal("SIGTERM")],
    ...(deps.platform === "win32" ? [["SIGBREAK", onSignal("SIGBREAK")] as [string, (...a: unknown[]) => void]] : []),
    ["exit", () => leave()],
  ];

  try {
    for (const [sig, fn] of handlers) deps.signals?.on(sig, fn);
    stdin.on("data", onData);
    stdout.on?.("resize", onResize);
    enter();
    draw(true);
    timer = deps.setInterval(guard(refresh), flags.intervalMs);
    guard(refresh)();
  } catch (e) {
    finish(1, e);
  }
  return result;
}

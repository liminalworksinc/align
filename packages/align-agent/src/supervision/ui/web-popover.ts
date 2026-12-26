// The Mission Control page align-d serves at GET /ui on its loopback listener (ui/server.ts, PLAN PR 6 task 9). The
// build compiles only src/**/*.ts and copies no assets, so the page is three string constants: POPOVER_STYLE,
// POPOVER_SCRIPT and POPOVER_HTML, which holds the other two inline. POPOVER_CSP allows exactly those two by their
// sha256 hashes, computed once when this module loads, and nothing else: no other script or style, no frame, no form,
// no base URL, and requests only to the page's own origin.
//
// The page holds no data when it is served. Its script:
// - reads the one-time launch code from the URL fragment (#c=<32 hex>, put there by the launch file align-d wrote,
//   D43) and right away replaces the address with /ui (history.replaceState), so the code is not left in history. A
//   fresh link pasted into a tab that already shows the page changes only the fragment, so hashchange starts it again;
// - trades the code once at POST /ui/session for the listener's session token, and keeps the token in a closure
//   variable only (never localStorage, a cookie or the address);
// - sends the token in the x-align-ui-token header on every request; a custom header makes any cross-origin request a
//   preflight, which the listener never answers;
// - asks GET /ui/state every 2 seconds, and after a failure waits twice as long each time, up to 30 seconds. The
//   listener lives inside align-d on a port of its own, so once align-d restarts or Mission Control is closed this
//   page can never reach it again: after LOST_AFTER polls in a row with no answer (or align-d's 503 while it closes)
//   the page stops and says to run align open for a new link;
// - redraws only when what it shows changed. Every state carries a new generated_at, so that field is left out of the
//   comparison and only the words that tell time ("Updated ...", "Stopped 12 min ago") follow it, in place; a poll that
//   changes nothing else keeps every node, so focus, a text selection and a click in progress are not lost. A real
//   redraw puts the focus back on the same button; when that is gone, on what now stands in its place (Resume after
//   Pause, the next card after one that was answered) or on its mission's card;
// - lists what ui/state.ts lists and in its order, the first FIRST_ROWS rows and every question at once and the rest
//   behind one button, and opens a mission's notes under the card whose button was pressed;
// - says what to do next while Align has seen no agent on this computer, in place of two empty lists;
// - links to the team's plan and to a shared session's goal on the server this computer is signed in to, in a new tab;
// - says notes, trouble and the end of the page through one small live region (#live), not the whole page;
// - builds the page with createElement and textContent only: no innerHTML, no eval, no inline handlers, so text an
//   agent wrote is shown as text and never runs.
// A relaxing button (a Mission Pass, approving a held send, ending a call) posts to its /ui route. align-d answers 202
// with a confirmation id in Touch ID mode, and the page then says "Confirm with Touch ID on this Mac" and follows
// GET /ui/confirm/<id>; in the other modes align-d answers 409 with the command the person runs in their own terminal,
// shown with a Copy button. Destructive or paid work (cleaning caches, cloud VMs, choosing where a mission goes on)
// has no button: the page shows the command only. Light and dark follow prefers-color-scheme.
import crypto from "node:crypto";
import { UI_NEEDS_CALL_FIRST } from "./state.ts";

export const POPOVER_STYLE = String.raw`
:root{color-scheme:light dark;--bg:#f6f6f4;--fg:#1d1d1f;--muted:#5d6066;--card:#fff;--line:#d8d8d4;--accent:#2353b8;--accent-fg:#fff;--warn:#8a5200;--bad:#b3261e;--good:#1d6f2f;--code:#efefec}
@media (prefers-color-scheme:dark){:root{--bg:#161618;--fg:#ececee;--muted:#a3a3aa;--card:#222226;--line:#3a3a40;--accent:#86a8ff;--accent-fg:#101014;--warn:#f0b35a;--bad:#ff8a80;--good:#7bd88f;--code:#2c2c31}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:760px;margin:0 auto;padding:16px;overflow-wrap:anywhere}
header{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-bottom:8px}
h1{font-size:17px;margin:0;flex:1 1 auto;letter-spacing:.02em}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:20px 0 8px}
h3{font-size:15px;margin:0 0 2px}
h4{font-size:13px;margin:12px 0 4px}
.pill{border:1px solid var(--line);border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600}
.pill.on{border-color:var(--warn);color:var(--warn)}
.meta,.muted{color:var(--muted);font-size:12px}
.banner{border:1px solid var(--warn);color:var(--warn);border-radius:6px;padding:8px 10px;margin:8px 0}
.ended{border-color:var(--bad);color:var(--bad)}
ul.plain{list-style:none;margin:0;padding:0}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:0 0 8px}
.row{display:flex;flex-wrap:wrap;gap:4px 12px}
.status{font-weight:600;font-size:12px}
.status.bad{color:var(--bad)}.status.warn{color:var(--warn)}.status.good{color:var(--good)}
.attention{color:var(--warn);margin:4px 0 0;padding-left:18px}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin-top:8px}
button{font:inherit;font-size:13px;border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:6px;padding:4px 10px;cursor:pointer}
button:hover{border-color:var(--accent)}
button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
button.relax{border-color:var(--accent);color:var(--accent)}
[tabindex="-1"]:focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-radius:4px}
a{color:var(--accent)}
a:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:2px}
p.goal,p.task{margin:2px 0}
ol.steps{margin:0 0 8px;padding-left:32px}
ol.steps li{padding:4px 0}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 12px;margin:8px 0 0}
dt{color:var(--muted);font-size:12px;line-height:20px}
dd{margin:0}
dd pre{margin:0;padding:6px 8px;max-height:40vh}
button.primary{background:var(--accent);color:var(--accent-fg);border-color:var(--accent)}
.hint{color:var(--muted);font-size:12px;margin-top:6px}
.cmd{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px}
code,pre{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--code);border-radius:4px}
code{padding:2px 6px;word-break:break-all}
pre{padding:10px;white-space:pre-wrap;word-break:break-word;max-height:60vh;overflow:auto;margin:8px 0 0}
.note{margin-top:6px;font-size:12px}
.proof-card{border:1px solid var(--line);border-radius:6px;padding:8px 10px;margin-top:8px;background:var(--bg)}
.proof-thumb{display:block;max-width:100%;max-height:220px;border-radius:4px;border:1px solid var(--line);margin-top:6px}
.proof-thumb.stale{opacity:.55;filter:grayscale(.4)}
.pill.stale{border-color:var(--warn);color:var(--warn)}
.launch-bar{margin-top:6px;padding:6px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg)}
.recipes summary{cursor:pointer;font-weight:600;font-size:13px}
.recipes p{margin:4px 0;font-size:12px}
.sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
footer{margin-top:24px;color:var(--muted);font-size:12px}
`;

export const POPOVER_SCRIPT = String.raw`
(() => {
  "use strict";
  const POLL_MS = 2000;
  const POLL_MAX_MS = 30000;
  const FOLLOW_MS = 1000;
  const FOLLOW_MAX = 200;
  const NOTE_MS = 60000;
  const LOST_AFTER = 3;
  const FIRST_ROWS = ${UI_NEEDS_CALL_FIRST};
  const RELINK_TEXT = "This page is no longer connected to Align. Run align open in your terminal for a new link.";
  const LOST_TEXT = "This page lost its connection to Align. If the background service restarted or Mission Control was closed, run align open in your terminal for a new link.";
  const TROUBLE_TEXT = "Align's background service did not answer. Trying again.";
  const MISSION = /^ms_[a-f0-9]{16}$/;
  const ACTION = /^ea_[0-9a-f]{12}$/;
  const CONFIRM = /^cf_[0-9a-f]{16}$/;
  const EVIDENCE_URL = /^\/ui\/evidence\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9]{1,12})?$/;
  const IMAGE_MIME = /^image\/(?:png|jpeg|webp)$/;
  const EVIDENCE_CACHE_MAX = 24;
  const app = document.getElementById("app");
  const live = document.getElementById("live");
  let token = null;
  let delay = POLL_MS;
  let timer = 0;
  let lost = 0;
  let ended = null;
  let trouble = null;
  let state = null;
  let shown = "";
  let moving = [];
  let keyed = new Map();
  let handoff = null;
  let allRows = false;
  let result = null;
  let evidenceVer = 0;
  const evidenceCache = new Map();
  const evidenceInFlight = new Set();
  const notes = new Map();

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  };
  const put = (parent, ...children) => {
    for (const c of children) if (c) parent.appendChild(c);
    return parent;
  };
  const count = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");
  const clock = { hour: "2-digit", minute: "2-digit" };
  const day = { weekday: "short", month: "short", day: "numeric" };
  /** A time of day; with its date when that is not today (of the state shown), or when a date is asked for. */
  const time = (ms, dated) => {
    if (typeof ms !== "number" || !(ms > 0)) return "";
    const d = new Date(ms);
    const now = new Date(state && state.generated_at ? state.generated_at : ms);
    return (dated || d.toDateString() !== now.toDateString() ? d.toLocaleDateString([], day) + ", " : "") + d.toLocaleTimeString([], clock);
  };
  /** How long ago, in the largest whole unit. */
  const ago = (ms) => {
    const m = Math.floor(Math.max(0, (state && state.generated_at ? state.generated_at : ms) - ms) / 60000);
    if (m < 1) return "just now";
    if (m < 60) return m + " min ago";
    const h = Math.floor(m / 60);
    return h < 48 ? h + " h ago" : Math.floor(h / 24) + " days ago";
  };
  const money = (n) => (typeof n === "number" ? "USD " + n.toFixed(2) : "not priced");
  const size = (n) => {
    if (typeof n !== "number" || !isFinite(n)) return "unknown";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i += 1;
    }
    return n.toFixed(i ? 1 : 0) + " " + units[i];
  };

  async function api(method, path, body) {
    const headers = {};
    if (token) headers["x-align-ui-token"] = token;
    const init = { method, headers, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" };
    if (method === "POST") {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body || {});
    }
    const res = await fetch(path, init);
    let json = null;
    try {
      json = await res.json();
    } catch (err) {
      json = null;
    }
    return { status: res.status, json: json && typeof json === "object" ? json : {} };
  }

  /** Tell a screen reader, through the one live region, without reading the page again. */
  function say(text) {
    if (live && text && live.textContent !== text) live.textContent = text;
  }

  /** Say how a press ended, under its card. It goes after a minute, unless the person still has something to do. */
  function setNote(key, n) {
    notes.set(key, n);
    result = key;
    say(n.text);
    if (n.command || n.waits) return;
    setTimeout(() => {
      if (notes.get(key) !== n) return;
      notes.delete(key);
      paint();
    }, NOTE_MS);
  }

  function end(text) {
    ended = text;
    token = null;
    clearTimeout(timer);
    say(text);
    paint();
  }

  function schedule() {
    clearTimeout(timer);
    if (!ended) timer = setTimeout(poll, delay);
  }

  async function poll() {
    if (ended) return;
    const mine = token;
    let r = null;
    try {
      r = await api("GET", "/ui/state");
    } catch (err) {
      r = null;
    }
    // A fresh link came in meanwhile: start() asks again with its own token.
    if (ended || token !== mine) return;
    if (r && r.status === 401) return end(RELINK_TEXT);
    if (r && r.status === 200) {
      state = r.json;
      trouble = null;
      delay = POLL_MS;
      lost = 0;
    } else {
      // No answer at all, or align-d's 503 while it closes: its listener does not come back on this port.
      lost = !r || r.status === 503 ? lost + 1 : 0;
      if (lost >= LOST_AFTER) return end(LOST_TEXT);
      if (trouble !== TROUBLE_TEXT) say(TROUBLE_TEXT);
      trouble = TROUBLE_TEXT;
      delay = Math.min(delay * 2, POLL_MAX_MS);
    }
    paint();
    schedule();
  }

  function refresh() {
    delay = POLL_MS;
    clearTimeout(timer);
    timer = setTimeout(poll, 150);
  }

  async function act(key, path, body) {
    setNote(key, { text: "Working...", waits: true });
    paint();
    let r;
    try {
      r = await api("POST", path, body);
    } catch (err) {
      setNote(key, { text: "Align's background service did not answer, so nothing changed." });
      return paint();
    }
    const j = r.json;
    if (r.status === 401) return end(RELINK_TEXT);
    if (r.status === 200) setNote(key, { text: typeof j.summary === "string" && j.summary ? j.summary : "Done." });
    else if (r.status === 202 && typeof j.pending === "string" && CONFIRM.test(j.pending)) {
      setNote(key, { text: "Confirm with Touch ID on this Mac.", waits: true });
      follow(key, j.pending, 0);
    } else {
      const text = typeof j.message === "string" && j.message ? j.message : typeof j.error === "string" && j.error ? j.error : "That did not work, so nothing changed.";
      setNote(key, { text, command: typeof j.command === "string" ? j.command : null });
    }
    paint();
    refresh();
  }

  async function follow(key, id, n) {
    if (ended || n > FOLLOW_MAX) return;
    let r = null;
    try {
      r = await api("GET", "/ui/confirm/" + id);
    } catch (err) {
      r = null;
    }
    if (r && r.status === 401) return end(RELINK_TEXT);
    if (r && r.status === 200 && r.json.status && r.json.status !== "waiting") {
      setNote(key, { text: typeof r.json.message === "string" && r.json.message ? r.json.message : "Done." });
      paint();
      return refresh();
    }
    setTimeout(() => follow(key, id, n + 1), FOLLOW_MS);
  }

  /** Open a mission's notes under the card (key) whose button was pressed, and move there. */
  async function openHandoff(key, missionId, title) {
    if (!MISSION.test(missionId)) return;
    const mine = (handoff = { key, title, text: "Loading..." });
    paint();
    focusOn("handoff");
    let text;
    try {
      const r = await api("GET", "/ui/mission/" + missionId + "/handoff");
      if (r.status === 401) return end(RELINK_TEXT);
      text = r.status === 200 && typeof r.json.md === "string" ? r.json.md : (typeof r.json.error === "string" ? r.json.error : "No handoff notes yet.");
    } catch (err) {
      text = "Align's background service did not answer.";
    }
    if (handoff !== mine) return;
    handoff = { key, title, text };
    paint();
  }

  function closeHandoff() {
    const key = handoff ? handoff.key + ":handoff" : null;
    handoff = null;
    paint();
    if (key) focusOn(key);
  }

  function handoffPanel() {
    const box = el("div", "");
    const h = target(el("h4", "", "Handoff notes: " + handoff.title), "handoff");
    return put(box, h, el("pre", "", handoff.text), button("Close notes", "Close the handoff notes", "", closeHandoff, "handoff:close"));
  }

  /** Words that tell time: words() again whenever a poll brings a new time, in the same node. */
  function telling(n, words) {
    n.textContent = words();
    moving.push([n, words]);
    return n;
  }

  /** Something that is not a button and can take the focus (a heading a press leads to). */
  function target(n, key) {
    n.tabIndex = -1;
    n.setAttribute("data-key", key);
    keyed.set(key, n);
    return n;
  }

  /** Move to what a key names; the browser scrolls it into view. */
  function focusOn(key) {
    const n = keyed.get(key);
    if (n) n.focus();
    return Boolean(n);
  }

  /** A button; its key names it the same way in every paint, so a redraw can give it the focus back. */
  function button(label, aria, cls, run, key) {
    const b = el("button", cls, label);
    b.type = "button";
    b.setAttribute("aria-label", aria);
    b.addEventListener("click", run);
    if (key) {
      b.setAttribute("data-key", key);
      keyed.set(key, b);
    }
    return b;
  }

  /** Text in which what stands between backticks is a command. */
  function words(node, text) {
    String(text).split("\`").forEach((part, i) => part && put(node, el(i % 2 ? "code" : "span", "", part)));
    return node;
  }

  function commandLine(command, key, label) {
    const row = el("div", "cmd");
    const btnLabel = label || "Copy";
    const copy = button(btnLabel, "Copy the command " + command, "", () => {
      const done = () => {
        copy.textContent = "Copied";
        setTimeout(() => { copy.textContent = btnLabel; }, 1500);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(command).then(done, () => { copy.textContent = "Select it to copy"; });
      else copy.textContent = "Select it to copy";
    }, key ? "copy:" + key : "");
    return put(row, el("code", "", command), copy);
  }

  function note(key) {
    const n = notes.get(key);
    if (!n) return null;
    const box = el("div", "note");
    put(box, el("span", "", n.text));
    if (n.command) put(box, commandLine(n.command, "note:" + key));
    return box;
  }

  function relaxHint(a, key) {
    const mode = state && state.host ? state.host.confirm : null;
    if (mode === "touch_id") return el("span", "hint", "Confirm with Touch ID on this Mac");
    if ((mode === "terminal" || mode === "remote_only") && a.command) {
      const box = el("div", "hint");
      return put(box, el("span", "", "Needs your approval key. Run in your terminal:"), commandLine(a.command, key));
    }
    return null;
  }

  function routeFor(kind, item, a) {
    if (a.id === "dismiss" && (kind === "alert" || kind === "question")) return { path: "/ui/dismiss", body: { kind, id: item.id } };
    if (kind === "send" && ACTION.test(item.id)) {
      if (a.id === "approve") return { path: "/ui/action/" + item.id + "/decision", body: { decision: "approve" } };
      if (a.id === "deny") return { path: "/ui/action/" + item.id + "/decision", body: { decision: "deny" } };
    }
    if (kind === "mission" && MISSION.test(item.id)) {
      if (a.id === "pass") return { path: "/ui/mission/" + item.id + "/pass", body: { hours: 24 } };
      if (a.id === "revoke_pass") return { path: "/ui/mission/" + item.id + "/pass", body: { hours: 0 } };
      if (a.id === "pause") return { path: "/ui/mission/" + item.id + "/pause", body: {} };
      if (a.id === "resume") return { path: "/ui/mission/" + item.id + "/resume", body: {} };
      if (a.id === "mode") return { path: "/ui/mission/" + item.id + "/mode", body: { mode: "design_only" } };
    }
    return null;
  }

  function actions(kind, item, label) {
    const key = kind + ":" + item.id;
    const box = el("div", "actions");
    const extra = [];
    for (const a of Array.isArray(item.actions) ? item.actions : []) {
      if (a.id === "handoff") {
        const mission = kind === "mission" ? item.id : item.mission_id;
        if (typeof mission === "string" && MISSION.test(mission)) put(box, button(a.label, a.label + ": " + label, "", () => openHandoff(key, mission, label), key + ":handoff"));
        continue;
      }
      const route = routeFor(kind, item, a);
      const akey = key + ":" + a.id;
      if (route) {
        // Approve answers what the person was asked; a Mission Pass only loosens a lock, so it never stands out.
        put(box, button(a.label, a.label + ": " + label, a.id === "approve" ? "relax" : "", () => act(key, route.path, route.body), akey));
        if (a.relaxing) extra.push(relaxHint(a, akey));
      } else if (a.command) {
        const box2 = el("div", "hint");
        extra.push(put(box2, el("span", "", a.label + " in your terminal:"), commandLine(a.command, akey)));
      }
    }
    const wrap = el("div", "");
    put(wrap, box.childNodes.length ? box : null, ...extra, note(key), handoff && handoff.key === key ? handoffPanel() : null);
    return wrap;
  }

  /** A link to the paired server. The key names it as a button's does. */
  function link(text, url, key, about) {
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) return el("span", "", text);
    const a = el("a", "", text);
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.setAttribute("aria-label", (about || text) + " (opens in a new tab)");
    a.setAttribute("data-key", key);
    keyed.set(key, a);
    return a;
  }

  /** A card and its heading, which the focus goes to when the card before it was answered and left. */
  function card(key, title) {
    const li = el("li", "card");
    return put(li, target(el("h3", "", title), "card:" + key));
  }

  function bytesToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    const step = 8192;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + step)));
    }
    return btoa(bin);
  }

  /** Fetch a lane screenshot using the authenticated token header and convert to an inline data URL (CSP img-src 'self' data:). */
  async function loadEvidence(url, key) {
    if (!token || !EVIDENCE_URL.test(url) || evidenceCache.has(key) || evidenceInFlight.has(key)) return;
    evidenceInFlight.add(key);
    const mine = token;
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: { "x-align-ui-token": mine },
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
      if (ended || token !== mine) return;
      if (res.status === 401) return end(RELINK_TEXT);
      const rawType = res.headers && typeof res.headers.get === "function" ? String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase() : "";
      if (res.status === 200 && IMAGE_MIME.test(rawType) && typeof res.arrayBuffer === "function") {
        const buf = await res.arrayBuffer();
        if (evidenceCache.size >= EVIDENCE_CACHE_MAX) {
          const oldest = evidenceCache.keys().next().value;
          if (oldest !== undefined) evidenceCache.delete(oldest);
        }
        evidenceCache.set(key, "data:" + rawType + ";base64," + bytesToBase64(buf));
      } else {
        evidenceCache.set(key, "error");
      }
      evidenceVer += 1;
      paint();
    } catch (err) {
      evidenceCache.set(key, "error");
      evidenceVer += 1;
    } finally {
      evidenceInFlight.delete(key);
    }
  }

  function header(s) {
    const h = el("header", "");
    put(h, el("h1", "", "Align Mission Control"));
    if (s && s.fleet) {
      const on = s.fleet.on_a_call === true;
      put(h, el("span", "pill" + (on ? " on" : ""), "On a Call: " + (on ? "ON" : "OFF")));
      if (typeof s.fleet.afk_since_ts === "number" && s.fleet.afk_since_ts > 0) {
        put(h, el("span", "pill on", "AFK"));
      }
      const label = on ? "End the call" : "Start On a Call";
      if (!s.offline && (on || s.host.platform !== "win32")) {
        put(h, button(label, label, on ? "relax" : "primary", () => act("fleet:call", "/ui/fleet/call", { on: !on }), "fleet:call"));
      }
    }
    if (s && s.plan_url) put(h, link("Team plan", s.plan_url, "plan", "Team plan on " + String(s.plan_url).split("/")[2]));
    return h;
  }

  function afkBanner(s) {
    if (!s || !s.fleet || typeof s.fleet.afk_since_ts !== "number" || !(s.fleet.afk_since_ts > 0)) return null;
    const box = el("div", "banner");
    const remote = s.fleet.afk_remote_mission_id ? " Remote Control armed for " + s.fleet.afk_remote_mission_id + "." : "";
    const until = typeof s.fleet.afk_until_ts === "number" && s.fleet.afk_until_ts > 0 ? " Until " + time(s.fleet.afk_until_ts) + "." : "";
    put(box, el("div", "", "AFK autopilot since " + time(s.fleet.afk_since_ts) + "." + until + remote));
    if (s.fleet.afk_delta && typeof s.fleet.afk_delta.summary === "string" && s.fleet.afk_delta.summary) {
      put(box, el("div", "meta", s.fleet.afk_delta.summary));
    }
    put(box, put(el("div", "hint"), el("span", "", "Return in your terminal for your delta brief:"), commandLine("align back", "afk:back")));
    return box;
  }

  /** Clickable https-only Remote Control link (validated server-side by validateRemoteControlUrl). */
  function remoteLink(url, key, about) {
    if (typeof url !== "string" || !/^https:\/\//.test(url)) return null;
    const a = link("Open in Remote Control", url, key, about || "Open in Remote Control");
    a.className = "pill on";
    return a;
  }

  function relayTarget(m) {
    const list = Array.isArray(m.launches) ? m.launches : [];
    const activeLaunch = list.find((l) => l && l.active);
    const harnesses = Array.isArray(m.harnesses) ? m.harnesses : [];
    const curHarness = (activeLaunch && activeLaunch.harness) || (harnesses.find((h) => h && h.live) || harnesses[0] || {}).harness || "";
    return curHarness === "codex" ? "claude" : "codex";
  }

  function relayCommand(m) {
    return "align relay " + m.id + " --to " + relayTarget(m);
  }

  function devtoolsHint(m, keySuffix) {
    const bits = [];
    if (m.repo) bits.push("project " + m.repo);
    if (m.latest_session_id) bits.push("session " + m.latest_session_id);
    const targetNote = bits.length ? " (" + bits.join(", ") + ")" : "";
    return put(
      el("div", "hint"),
      el("span", "", "Inspect in claude-devtools" + targetNote + ":"),
      commandLine("claude-devtools", "devtools:" + keySuffix),
    );
  }

  function launchBar(m, shownRemote) {
    const list = Array.isArray(m.launches) ? m.launches : [];
    if (!list.length) return null;
    const active = list.filter((l) => l && l.active);
    const shownList = active.length ? active : list.slice(0, 1);
    const box = el("div", "launch-bar");
    for (const l of shownList) {
      const row = el("div", "row");
      const modeText = l.exec_mode === "bg" ? "Background" : l.exec_mode === "tmux" ? "Tmux" : l.exec_mode === "remote" ? "Remote" : l.exec_mode === "headless" ? "Headless" : "Interactive";
      put(row, el("span", "pill" + (l.active ? " on" : ""), modeText + ": " + l.label + (l.recipe ? " (" + l.recipe + ")" : "")));
      if (l.bg_handle) put(row, el("span", "muted", "Handle: " + l.bg_handle));
      if (l.lane_id) put(row, el("span", "muted", "Lane: " + l.lane_id));
      if (l.active && l.remote_url) {
        const a = remoteLink(l.remote_url, "remote:" + m.id + ":" + l.launch_id, "Open " + m.title + " in Remote Control");
        if (a) {
          put(row, a);
          shownRemote.add(l.remote_url);
        }
      }
      put(box, row);
      if (l.attach_command) {
        put(box, put(el("div", "hint"), el("span", "", "Attach in your terminal:"), commandLine(l.attach_command, "attach:" + m.id + ":" + l.launch_id)));
      }
    }
    return box;
  }

  function proofCards(m, s) {
    const list = Array.isArray(m.ui_evidence) ? m.ui_evidence : [];
    if (!list.length) return null;
    const wrap = el("div", "");
    const target = relayTarget(m);
    const targetName = target === "codex" ? "Codex" : "Claude Code";
    const relayCmd = relayCommand(m);
    for (const ev of list) {
      if (!ev || typeof ev !== "object") continue;
      const box = el("div", "proof-card");
      const head = el("div", "row");
      put(head, el("span", "status", "UI check (" + ev.lane_id + ")"));
      if (ev.route) put(head, el("code", "", ev.route));
      put(head, el("span", "muted", count(ev.console_errors || 0, "console error") + ", " + (ev.network_5xx || 0) + " 5xx"));
      if (ev.stale) put(head, el("span", "pill stale", "Stale: files edited since last UI check"));
      else if ((ev.console_errors || 0) > 0 || (ev.network_5xx || 0) > 0) put(head, el("span", "status bad", "Issues observed"));
      else put(head, el("span", "status good", "Observed clean"));
      put(box, head);
      if (ev.summary) put(box, el("div", "meta", ev.summary));
      if (ev.diff_stat) put(box, el("div", "meta", "Diff: " + ev.diff_stat));
      if (typeof ev.screenshot_url === "string" && EVIDENCE_URL.test(ev.screenshot_url)) {
        const key = ev.lane_id + ":" + (ev.observed_at || 0);
        const cached = evidenceCache.get(key);
        if (cached && cached.indexOf("data:image/") === 0) {
          const img = el("img", "proof-thumb" + (ev.stale ? " stale" : ""));
          img.src = cached;
          img.alt = "UI screenshot for " + ev.lane_id + (ev.route ? " on " + ev.route : "");
          put(box, img);
          if (ev.stale) put(box, el("div", "muted", "Screenshot is stale (code edited since capture)."));
        } else if (cached === "error") {
          put(box, el("div", "muted", "Screenshot unavailable."));
        } else {
          put(box, el("div", "muted", "Loading screenshot..."));
          loadEvidence(ev.screenshot_url, key);
        }
      }
      const laneName = (typeof ev.lane_name === "string" && ev.lane_name) ? ev.lane_name : String(ev.lane_id).replace(/^ln_/, "").split(".")[0];
      const cmds = el("div", "hint");
      put(
        cmds,
        put(el("div", ""), el("span", "", "Land lane:"), commandLine("align lane land " + laneName, "proof:land:" + m.id + ":" + ev.lane_id)),
        put(el("div", ""), el("span", "", "Pass baton to " + targetName + ":"), commandLine(relayCmd, "proof:relay:" + m.id + ":" + ev.lane_id)),
        put(el("div", ""), el("span", "", "Executive delta:"), commandLine("align back", "proof:back:" + m.id + ":" + ev.lane_id)),
      );
      if (s && s.claude_devtools_installed === true) {
        put(cmds, devtoolsHint(m, "proof:" + m.id + ":" + ev.lane_id));
      }
      put(box, cmds);
      put(wrap, box);
    }
    return wrap;
  }

  function recipesRef() {
    const det = el("details", "card recipes");
    put(
      det,
      el("summary", "", "Quick launch recipes (align go)"),
      put(el("p", ""), el("code", "", "align go fix"), el("span", "", " isolated worktree lane with draft-only lock")),
      put(el("p", ""), el("code", "", "align go ui"), el("span", "", " worktree lane with isolated Chrome DevTools and passive UI checks")),
      put(el("p", ""), el("code", "", "align go review <pr>"), el("span", "", " read-only design-only PR review")),
      put(el("p", ""), el("code", "", "align go remote"), el("span", "", " governed Remote Control session in a worktree lane")),
    );
    return det;
  }

  /** What to do next while no agent of theirs shows here yet. */
  function firstSteps(s) {
    const sec = el("section", "");
    put(sec, el("h2", "", "No agents yet"));
    const list = el("ol", "card steps");
    s.first_steps.forEach((step, i) => put(list, put(el("li", ""), el("span", "", step.text), step.command ? commandLine(step.command, "step:" + i) : null)));
    return put(sec, list);
  }

  /** A goal of the team's plan. Its title is the one of the version in force, so that version's number stands next to it. */
  function goalLine(g, key) {
    const has = typeof g.version === "number" ? g.version : 0, version = g.newer || has;
    const late = g.newer ? ", not delivered yet." + (has ? " The agent has version " + has + "." : "") : "";
    return put(el("p", "goal"), el("span", "", "Goal: "), link(g.title, g.url, key), el("span", "", (version ? ", version " + version : "") + late));
  }

  /** All of what a held send would do: this page is on the person's own computer. */
  function sendFacts(n) {
    const box = el("dl", "");
    const fact = (name, value) => put(box, el("dt", "", name), put(el("dd", ""), value));
    fact(n.send.local ? "Where" : "To", el("span", "", n.send.to));
    if (n.send.subject) fact(n.send.local ? "What" : "Subject", el("span", "", n.send.subject));
    if (n.send.text) fact(n.send.local ? "In full" : "What it sends", el("pre", "", n.send.text));
    if (n.send.note) fact("", el("span", "muted", n.send.note));
    return box;
  }

  function needsCall(s) {
    const sec = el("section", "");
    const items = Array.isArray(s.needs_call) ? s.needs_call : [];
    const unlisted = s.more_needs_call || 0;
    const badge = s.badge || { needs_call: items.length, high: 0 };
    const first = allRows ? items.length : Math.min(items.length, Math.max(FIRST_ROWS, items.filter((n) => n.kind === "question" && !n.quiet).length));
    const hidden = items.length - first + unlisted;
    put(sec, target(el("h2", "", "Needs your call (" + badge.needs_call + ")" + (badge.high ? ", " + count(badge.high, "alert") : "") + (hidden ? ", " + hidden + " more not shown" : "")), "needs"));
    // The answer to a row that has left the list has no card to stand under.
    if (result && /^(?:send|alert|question):/.test(result) && !items.some((n) => rowKey(n) === result)) put(sec, note(result));
    if (!items.length) return put(sec, el("p", "muted", "Nothing is waiting for you."));
    const list = el("ul", "plain");
    items.slice(0, first).forEach((n, i) => {
      const li = card(rowKey(n), n.title);
      li.setAttribute("data-row", String(i));
      const row = el("div", "row muted");
      if (n.mission_title) put(row, el("span", "", n.mission_title));
      if (n.boundary) put(row, el("span", "", "Held by " + n.boundary));
      if (n.at) put(row, el("span", "", time(n.at)));
      if (n.expires_at) put(row, el("span", "", "Waits until " + time(n.expires_at, true)));
      if (n.quiet) put(row, telling(el("span", ""), () => "Asked " + ago(n.at) + ". Its session has done nothing since."));
      put(li, row);
      if (n.send) put(li, sendFacts(n));
      else if (n.detail) put(li, el("p", "", n.detail));
      if (n.folded && n.kind === "alert") put(li, el("p", "muted", "The newest of " + (n.folded + 1) + " alerts about it."));
      if (n.folded && n.send) put(li, put(el("div", "hint"), el("span", "", "Takes the place of " + count(n.folded, "earlier attempt") + ". See all of them in your terminal:"), commandLine("align sent --pending", rowKey(n) + ":earlier")));
      put(li, actions(rowKind(n), n, n.title));
      put(list, li);
    });
    put(sec, list);
    if (first < items.length) {
      put(sec, button("Show " + (items.length - first) + " more", "Show " + (items.length - first) + " more rows that need your call", "", () => {
        allRows = true;
        paint();
        focusOn("card:" + rowKey(items[first]));
      }, "needs:more"));
    }
    if (unlisted) put(sec, el("p", "muted", count(unlisted, "more row is", "more rows are") + " not on this page. They show up here as you deal with these."));
    return sec;
  }

  const rowKind = (n) => (n.kind === "send_approval" ? "send" : n.kind);
  const rowKey = (n) => rowKind(n) + ":" + n.id;

  /** The word for a mission and its color, from what the state knows of it (ui/state.ts missionNow). */
  function nowWords(m) {
    const n = m.now || { word: "stopped", at: null };
    const at = typeof n.at === "number" ? n.at : null;
    if (n.word === "waiting") return ["warn", "Waiting for you" + (at ? " since " + time(at) : "")];
    if (n.word === "working") return ["good", "Working"];
    if (n.word === "quiet") return ["", "No activity for " + ago(at).replace(/ ago$/, "")];
    if (n.word === "limit") return ["warn", at ? "Usage limit until " + time(at) : "Stopped at a usage limit"];
    if (n.word === "paused") return ["warn", "Paused" + (at ? " since " + time(at) : "")];
    return ["", at ? "Stopped " + ago(at) : "No sessions yet"];
  }

  /** The check that decides, in words: what ran, how it ended and when, and what changed after it. */
  function checkWords(v) {
    const check = v.check || "The check";
    const at = v.at ? " at " + time(v.at) : "";
    const open = !v.no_result ? "" : v.no_result_why === "no_tests" ? v.no_result + " ran no tests"
      : v.no_result_why ? v.no_result + " exited 0, but its output reports failures" : "No result yet: " + v.no_result;
    const said = v.state === "stuck_loop" ? "Keeps repeating: " + (v.loop || "the same step")
      : v.passed === false ? check + " failed" + at
      : v.state === "check_passed" ? check + " passed" + at + ", after the last change"
      : v.state === "unverified" ? (v.passed ? "Changed since " + check + " passed" + at : "Changed, and no check has passed since")
      : v.passed ? check + " passed" + at : open ? "" : "No check in the last 24 hours";
    return [said, open, v.beside && "Does not count: " + v.beside, v.checkouts && "Checkouts: " + v.checkouts].filter(Boolean).join(". ");
  }

  function missions(s) {
    const sec = el("section", "");
    put(sec, el("h2", "", "Missions"));
    const items = Array.isArray(s.missions) ? s.missions : [];
    if (!items.length) put(sec, el("p", "muted", "No open missions."));
    const list = el("ul", "plain");
    for (const m of items) {
      const goals = Array.isArray(m.goals) ? m.goals : [];
      const li = card("mission:" + m.id, m.title);
      goals.forEach((g, i) => put(li, goalLine(g, "goal:" + m.id + ":" + i)));
      if (m.task) put(li, el("p", "task", "Task: " + m.task));
      const row = el("div", "row");
      put(row, telling(el("span", ("status " + nowWords(m)[0]).trim()), () => nowWords(m)[1]));
      if (m.repo) put(row, el("span", "muted", m.repo + (m.branch ? " on " + m.branch : "")));
      put(li, row);
      const facts = el("div", "row muted");
      const apps = (Array.isArray(m.harnesses) ? m.harnesses : []).filter((h) => h.live).map((h) => h.label + (h.model ? " (" + h.model + ")" : ""));
      if (apps.length) put(facts, el("span", "", apps.join(", ")));
      if (m.verification) put(facts, el("span", m.verification.passed === false || m.verification.state === "stuck_loop" ? "status bad" : "", checkWords(m.verification)));
      if (m.pr) put(facts, el("span", "", "Pull request #" + m.pr.number + ", checks " + m.pr.ci));
      put(facts, el("span", "", "Today " + money(m.spend_today_usd) + (m.unpriced_today ? " and some not priced" : "")));
      if (m.mode) put(facts, el("span", "", "Lock: " + String(m.mode.mode).replace(/_/g, " ") + (m.mode.expires_at ? " until " + time(m.mode.expires_at) : "")));
      if (m.pass_until) put(facts, el("span", "", "Mission Pass until " + time(m.pass_until)));
      if (m.live_sessions + m.paused_sessions > 1) put(facts, el("span", "", [m.live_sessions ? count(m.live_sessions, "session") + " in the last 24 hours" : "", m.paused_sessions ? count(m.paused_sessions, "session") + " paused" : ""].filter(Boolean).join(", ")));
      put(li, facts);
      const paused = Array.isArray(m.paused) ? m.paused : [];
      if (paused.length) {
        const ul = el("ul", "plain muted");
        for (const p of paused) {
          const item = el("li", "", p.harness + " session " + p.session + ": " + p.paused_by_label + (p.at ? " at " + time(p.at) : "") + (p.note ? ". " + p.note : ""));
          put(ul, p.resume ? put(el("li", ""), el("span", "", item.textContent + ". To let it go on, run in your terminal:"), commandLine(p.resume, "resume:" + p.session)) : item);
        }
        put(li, ul);
      }
      const attention = Array.isArray(m.attention) ? m.attention : [];
      if (attention.length) {
        const ul = el("ul", "attention");
        for (const a of attention) put(ul, el("li", "", a));
        put(li, ul);
      }
      if (m.log_only) put(li, words(el("div", "hint"), m.log_only));
      const shownRemote = new Set();
      put(li, launchBar(m, shownRemote));
      if (m.remote_url && !shownRemote.has(m.remote_url)) {
        const ra = remoteLink(m.remote_url, "remote:" + m.id, "Open " + m.title + " in Remote Control");
        if (ra) put(li, put(el("div", "hint"), ra));
      }
      const proofs = proofCards(m, s);
      put(li, proofs);
      if (!proofs) {
        if (m.status === "active" || m.live_sessions > 0) {
          const target = relayTarget(m);
          put(
            li,
            put(
              el("div", "hint"),
              el("span", "", "Pass baton to " + (target === "codex" ? "Codex" : "Claude Code") + ":"),
              commandLine(relayCommand(m), "relay:" + m.id, "Copy relay"),
            ),
          );
        }
        if (s.claude_devtools_installed === true) {
          put(li, devtoolsHint(m, m.id));
        }
      }
      put(li, actions("mission", m, m.title));
      put(list, li);
    }
    put(sec, list);
    if (s.more_missions > 0) put(sec, put(el("div", "hint"), el("span", "", count(s.more_missions, "more mission is", "more missions are") + " not shown here. See all of them in your terminal:"), commandLine("align mission list", "missions:more")));
    return sec;
  }

  function receipts(s) {
    const sec = el("section", "");
    put(sec, el("h2", "", "External receipts (today)"));
    const items = Array.isArray(s.receipts) ? s.receipts : [];
    if (!items.length) return put(sec, el("p", "muted", "Nothing went out today."));
    const list = el("ul", "plain");
    for (const r of items) {
      const li = el("li", "card");
      put(li, el("h3", "", r.label));
      const row = el("div", "row muted");
      put(row, el("span", "status " + (r.status === "failed" ? "bad" : "good"), r.status), el("span", "", r.target), el("span", "", time(r.at)));
      if (r.mission_title) put(row, el("span", "", r.mission_title));
      put(li, row);
      if (r.url) put(li, el("p", "muted", "Receipt: " + r.url));
      put(list, li);
    }
    return put(sec, list);
  }

  function resources(s) {
    const r = s.resources;
    if (!r) return null;
    const sec = el("section", "");
    put(sec, el("h2", "", "Resources"));
    const card = el("div", "card");
    const row = el("div", "row");
    put(row, el("span", "", "Agent spend today: " + money(r.spend_today_usd)));
    if (typeof r.savings_hint_usd === "number") put(row, el("span", "", "Temp folder runs, last 24 hours: " + money(r.savings_hint_usd)));
    if (typeof r.disk_free_pct === "number") put(row, el("span", "status " + (r.disk_low ? "bad" : "good"), "Disk free: " + size(r.disk_free_bytes) + " (" + Math.round(r.disk_free_pct) + "%)"));
    if (r.measured_at) put(row, el("span", "muted", "Measured " + time(r.measured_at)));
    put(card, row);
    if (typeof r.reclaimable_bytes === "number" && r.reclaimable_bytes > 0) {
      put(card, put(el("div", "hint"), el("span", "", "Build caches take " + size(r.reclaimable_bytes) + ". See what can go, in your terminal:"), commandLine("align clean --preview", "resources:clean")));
    }
    if (r.idle_vms > 0) {
      put(card, put(el("div", "hint"), el("span", "", r.idle_vms + " cloud " + (r.idle_vms === 1 ? "VM is" : "VMs are") + " running under a watch. See them in your terminal:"), commandLine("align watch list", "resources:vms")));
    }
    return put(sec, card);
  }

  const metaText = (s) => "Updated " + time(s.generated_at) + ". Align " + (s.host ? s.host.version : "");

  /**
   * Draw the page when what it shows changed. generated_at is new in every state, so it is left out of the comparison:
   * when nothing else changed only the words that tell time follow it and every node stays, with its focus, selection
   * and any click in progress. A real redraw gives the focus back to the button with the same key.
   */
  function paint() {
    const view = JSON.stringify([state ? Object.assign({}, state, { generated_at: 0 }) : null, ended, trouble, handoff, allRows, evidenceVer, [...notes.entries()]]);
    if (view === shown) {
      for (const [n, words] of moving) {
        const text = words();
        if (n.textContent !== text) n.textContent = text;
      }
      return;
    }
    shown = view;
    const active = document.activeElement;
    const focused = active && app.contains(active) && typeof active.getAttribute === "function" ? active.getAttribute("data-key") : null;
    let at = focused ? active : null;
    while (at && at !== app && !(typeof at.getAttribute === "function" && at.getAttribute("data-row"))) at = at.parentNode;
    const row = at && at !== app ? Number(at.getAttribute("data-row")) : -1;
    keyed = new Map();
    moving = [];
    const main = [];
    main.push(header(state));
    if (ended) {
      main.push(el("p", "banner ended", ended));
      return app.replaceChildren(...main);
    }
    if (trouble) main.push(el("p", "banner", trouble));
    if (!state) {
      main.push(el("p", "muted", "Loading..."));
      app.replaceChildren(...main);
    } else {
      main.push(telling(el("p", "meta"), () => metaText(state)));
      const afk = afkBanner(state);
      if (afk) main.push(afk);
      const warnings = Array.isArray(state.warnings) ? state.warnings : [];
      for (const w of warnings) main.push(words(el("p", "banner"), w));
      if (notes.has("fleet:call")) main.push(note("fleet:call"));
      if (Array.isArray(state.first_steps) && state.first_steps.length) {
        main.push(firstSteps(state), state.needs_call.length ? needsCall(state) : null, resources(state));
      } else main.push(needsCall(state), missions(state), receipts(state), resources(state), recipesRef());
      main.push(el("footer", "", "Loosening a lock asks for your confirmation. This page shows what Align's background service knows and keeps nothing itself."));
      app.replaceChildren(...main.filter(Boolean));
    }
    if (!focused || focusOn(focused) || !state) return;
    // The button is gone. In a mission Resume stands where Pause stood, and Pause where Resume stood; else go to its card.
    const mission = (/ms_[a-f0-9]{16}/.exec(focused) || [""])[0];
    if (mission) {
      const twin = /:pause$/.test(focused) ? ":resume" : ":pause";
      if (!focusOn("mission:" + mission + twin) && !focusOn("card:mission:" + mission)) focusOn("needs");
      return;
    }
    // The card that had the focus was answered and left: go to the one now in its place, else the last one, else the list.
    if (row < 0) return;
    const rows = state.needs_call;
    if (!rows.length || !focusOn("card:" + rowKey(rows[Math.min(row, rows.length - 1)]))) focusOn("needs");
  }

  /** Trade the link's code for the token. A link pasted into this tab starts the page again, whatever it showed. */
  async function start() {
    const m = /^#c=([a-f0-9]{32})$/.exec(location.hash);
    history.replaceState(null, "", "/ui");
    if (!m) {
      // A link that was cut short, pasted into a page that works: the page goes on, as with a link already used.
      if (!token) end("This page needs a fresh link. Run align open in your terminal.");
      return;
    }
    clearTimeout(timer);
    let next = null;
    try {
      const r = await api("POST", "/ui/session", { code: m[1] });
      if (r.status === 200 && typeof r.json.token === "string") next = r.json.token;
      else if (!token) return end("This link was already used or has expired. Run align open in your terminal for a new one.");
    } catch (err) {
      if (!token) return end("Align's background service did not answer. Run align open in your terminal to try again.");
    }
    if (next) {
      token = next;
      ended = null;
      trouble = null;
      delay = POLL_MS;
      lost = 0;
    }
    paint();
    poll();
  }

  window.addEventListener("hashchange", () => {
    if (/^#c=/.test(location.hash)) start();
  });
  start();
})();
`;

/** sha256 of a CSP source text, base64, as a CSP hash source. */
function cspHash(text: string): string {
  return `'sha256-${crypto.createHash("sha256").update(text, "utf8").digest("base64")}'`;
}

export const POPOVER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Align Mission Control</title>
<style>${POPOVER_STYLE}</style>
</head>
<body>
<main id="app"><p>Loading Align Mission Control...</p></main>
<p id="live" class="sr" role="status" aria-live="polite"></p>
<script>${POPOVER_SCRIPT}</script>
</body>
</html>
`;

/** The page's Content-Security-Policy: its own script and style by hash, requests to its own origin only. */
export const POPOVER_CSP =
  `default-src 'none'; script-src ${cspHash(POPOVER_SCRIPT)}; style-src ${cspHash(POPOVER_STYLE)}; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

// The Mission Control page align-d serves at GET /ui on its loopback listener (ui/server.ts, PLAN PR 6 task 9). The
// build compiles only src/**/*.ts and copies no assets, so the page is three string constants: POPOVER_STYLE,
// POPOVER_SCRIPT and POPOVER_HTML, which holds the other two inline. POPOVER_CSP allows exactly those two by their
// sha256 hashes, computed once when this module loads, and nothing else: no other script or style, no frame, no form,
// no base URL, and requests only to the page's own origin.
//
// The page holds no data when it is served. Its script:
// - reads the one-time launch code from the URL fragment (#c=<32 hex>, put there by the launch file align-d wrote,
//   D43) and right away replaces the address with /ui (history.replaceState), so the code is not left in history;
// - trades the code once at POST /ui/session for the listener's session token, and keeps the token in a closure
//   variable only (never localStorage, a cookie or the address);
// - sends the token in the x-align-ui-token header on every request; a custom header makes any cross-origin request a
//   preflight, which the listener never answers;
// - asks GET /ui/state every 2 seconds, and after a failure waits twice as long each time, up to 30 seconds. The
//   listener lives inside align-d on a port of its own, so once align-d restarts or Mission Control is closed this
//   page can never reach it again: after LOST_AFTER polls in a row with no answer (or align-d's 503 while it closes)
//   the page stops and says to run align open for a new link;
// - redraws only when what it shows changed. Every state carries a new generated_at, so that field is left out of the
//   comparison and only the "Updated" line follows it; a poll that changes nothing else keeps every node, so focus, a
//   text selection and a click in progress are not lost. A real redraw puts the focus back on the same button;
// - says notes, trouble and the end of the page through one small live region (#live), not the whole page;
// - builds the page with createElement and textContent only: no innerHTML, no eval, no inline handlers, so text an
//   agent wrote is shown as text and never runs.
// A relaxing button (a Mission Pass, approving a held send, ending a call) posts to its /ui route. align-d answers 202
// with a confirmation id in Touch ID mode, and the page then says "Confirm with Touch ID on this Mac" and follows
// GET /ui/confirm/<id>; in the other modes align-d answers 409 with the command the person runs in their own terminal,
// shown with a Copy button. Destructive or paid work (cleaning caches, cloud VMs, choosing where a mission goes on)
// has no button: the page shows the command only. Light and dark follow prefers-color-scheme.
import crypto from "node:crypto";

export const POPOVER_STYLE = String.raw`
:root{color-scheme:light dark;--bg:#f6f6f4;--fg:#1d1d1f;--muted:#5d6066;--card:#fff;--line:#d8d8d4;--accent:#2353b8;--accent-fg:#fff;--warn:#8a5200;--bad:#b3261e;--good:#1d6f2f;--code:#efefec}
@media (prefers-color-scheme:dark){:root{--bg:#161618;--fg:#ececee;--muted:#a3a3aa;--card:#222226;--line:#3a3a40;--accent:#86a8ff;--accent-fg:#101014;--warn:#f0b35a;--bad:#ff8a80;--good:#7bd88f;--code:#2c2c31}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:760px;margin:0 auto;padding:16px}
header{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-bottom:8px}
h1{font-size:17px;margin:0;flex:1 1 auto;letter-spacing:.02em}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:20px 0 8px}
h3{font-size:15px;margin:0 0 2px}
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
button.primary{background:var(--accent);color:var(--accent-fg);border-color:var(--accent)}
.hint{color:var(--muted);font-size:12px}
.cmd{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px}
code,pre{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--code);border-radius:4px}
code{padding:2px 6px;word-break:break-all}
pre{padding:10px;white-space:pre-wrap;word-break:break-word;max-height:60vh;overflow:auto;margin:8px 0 0}
.note{margin-top:6px;font-size:12px}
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
  const LOST_AFTER = 3;
  const RELINK_TEXT = "This page is no longer connected to Align. Run align open in your terminal for a new link.";
  const LOST_TEXT = "This page lost its connection to Align. If the background service restarted or Mission Control was closed, run align open in your terminal for a new link.";
  const TROUBLE_TEXT = "Align's background service did not answer. Trying again.";
  const MISSION = /^ms_[a-f0-9]{16}$/;
  const ACTION = /^ea_[0-9a-f]{12}$/;
  const CONFIRM = /^cf_[0-9a-f]{16}$/;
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
  let meta = null;
  let keyed = new Map();
  let handoff = null;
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
  const time = (ms) => (typeof ms === "number" && ms > 0 ? new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");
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

  function setNote(key, n) {
    notes.set(key, n);
    say(n.text);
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
    let r = null;
    try {
      r = await api("GET", "/ui/state");
    } catch (err) {
      r = null;
    }
    if (ended) return;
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
    setNote(key, { text: "Working..." });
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
      setNote(key, { text: "Confirm with Touch ID on this Mac." });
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

  async function openHandoff(missionId, title) {
    if (!MISSION.test(missionId)) return;
    handoff = { title, text: "Loading..." };
    paint();
    try {
      const r = await api("GET", "/ui/mission/" + missionId + "/handoff");
      if (r.status === 401) return end(RELINK_TEXT);
      handoff = { title, text: r.status === 200 && typeof r.json.md === "string" ? r.json.md : (typeof r.json.error === "string" ? r.json.error : "No handoff notes yet.") };
    } catch (err) {
      handoff = { title, text: "Align's background service did not answer." };
    }
    paint();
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

  function commandLine(command, key) {
    const row = el("div", "cmd");
    const copy = button("Copy", "Copy the command " + command, "", () => {
      const done = () => {
        copy.textContent = "Copied";
        setTimeout(() => { copy.textContent = "Copy"; }, 1500);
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
    if (kind === "send" && ACTION.test(item.id)) {
      if (a.id === "approve") return { path: "/ui/action/" + item.id + "/decision", body: { decision: "approve" } };
      if (a.id === "deny") return { path: "/ui/action/" + item.id + "/decision", body: { decision: "deny" } };
    }
    if (kind === "mission" && MISSION.test(item.id)) {
      if (a.id === "pass") return { path: "/ui/mission/" + item.id + "/pass", body: { hours: 24 } };
      if (a.id === "revoke_pass") return { path: "/ui/mission/" + item.id + "/pass", body: { hours: 0 } };
      if (a.id === "pause") return { path: "/ui/mission/" + item.id + "/pause", body: {} };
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
        if (typeof mission === "string" && MISSION.test(mission)) put(box, button(a.label, a.label + ": " + label, "", () => openHandoff(mission, label), key + ":handoff"));
        continue;
      }
      const route = routeFor(kind, item, a);
      const akey = key + ":" + a.id;
      if (route) {
        put(box, button(a.label, a.label + ": " + label, a.relaxing ? "relax" : "", () => act(key, route.path, route.body), akey));
        if (a.relaxing) extra.push(relaxHint(a, akey));
      } else if (a.command) {
        const box2 = el("div", "hint");
        extra.push(put(box2, el("span", "", a.label + " in your terminal:"), commandLine(a.command, akey)));
      }
    }
    const wrap = el("div", "");
    put(wrap, box.childNodes.length ? box : null, ...extra, note(key));
    return wrap;
  }

  function header(s) {
    const h = el("header", "");
    put(h, el("h1", "", "Align Mission Control"));
    if (s && s.fleet) {
      const on = s.fleet.on_a_call === true;
      put(h, el("span", "pill" + (on ? " on" : ""), "On a Call: " + (on ? "ON" : "OFF")));
      const label = on ? "End the call" : "Start On a Call";
      if (!s.offline && (on || s.host.platform !== "win32")) {
        put(h, button(label, label, on ? "relax" : "primary", () => act("fleet:call", "/ui/fleet/call", { on: !on }), "fleet:call"));
      }
    }
    return h;
  }

  function needsCall(s) {
    const sec = el("section", "");
    put(sec, el("h2", "", "Needs your call"));
    const items = Array.isArray(s.needs_call) ? s.needs_call : [];
    if (!items.length) return put(sec, el("p", "muted", "Nothing is waiting for you."));
    const list = el("ul", "plain");
    for (const n of items) {
      const li = el("li", "card");
      put(li, el("h3", "", n.title));
      const row = el("div", "row muted");
      if (n.mission_title) put(row, el("span", "", n.mission_title));
      if (n.boundary) put(row, el("span", "", "Held by " + n.boundary));
      if (n.at) put(row, el("span", "", time(n.at)));
      if (n.expires_at) put(row, el("span", "", "Waits until " + time(n.expires_at)));
      put(li, row);
      if (n.detail) put(li, el("p", "", n.detail));
      put(li, actions(n.kind === "send_approval" ? "send" : n.kind, n, n.title));
      put(list, li);
    }
    return put(sec, list);
  }

  const STATUS_WORDS = { active: "Active", waiting_human: "Waiting for you", stalled: "Stalled", paused: "Paused" };
  const VERIFY_WORDS = { verified: "Checks pass", failing: "Checks fail", stuck_loop: "Stuck in a loop", unverified: "Not checked since the last change", idle: "No recent checks" };

  function missions(s) {
    const sec = el("section", "");
    put(sec, el("h2", "", "Active missions"));
    const items = Array.isArray(s.missions) ? s.missions : [];
    if (!items.length) put(sec, el("p", "muted", "No active missions."));
    const list = el("ul", "plain");
    for (const m of items) {
      const li = el("li", "card");
      put(li, el("h3", "", m.title));
      const row = el("div", "row");
      const st = m.status === "stalled" ? "warn" : m.status === "waiting_human" ? "warn" : m.status === "paused" ? "bad" : "good";
      put(row, el("span", "status " + st, STATUS_WORDS[m.status] || m.status));
      if (m.repo) put(row, el("span", "muted", m.repo + (m.branch ? " on " + m.branch : "")));
      put(li, row);
      const facts = el("div", "row muted");
      const live = (Array.isArray(m.harnesses) ? m.harnesses : []).filter((h) => h.live).map((h) => h.label + (h.model ? " (" + h.model + ")" : ""));
      if (live.length) put(facts, el("span", "", live.join(", ")));
      if (m.verification) put(facts, el("span", "", (VERIFY_WORDS[m.verification.state] || m.verification.state) + (m.verification.check ? ": " + m.verification.check : "")));
      if (m.pr) put(facts, el("span", "", "Pull request #" + m.pr.number + ", checks " + m.pr.ci));
      put(facts, el("span", "", "Today " + money(m.spend_today_usd) + (m.unpriced_today ? " and some not priced" : "")));
      if (m.mode) put(facts, el("span", "", "Lock: " + String(m.mode.mode).replace(/_/g, " ") + (m.mode.expires_at ? " until " + time(m.mode.expires_at) : "")));
      if (m.pass_until) put(facts, el("span", "", "Mission Pass until " + time(m.pass_until)));
      put(facts, el("span", "", m.live_sessions + " live, " + m.paused_sessions + " paused"));
      put(li, facts);
      const paused = Array.isArray(m.paused) ? m.paused : [];
      if (paused.length) {
        const ul = el("ul", "plain muted");
        for (const p of paused) put(ul, el("li", "", p.harness + " session " + p.session + ": " + p.paused_by_label + (p.at ? " at " + time(p.at) : "")));
        put(li, ul);
      }
      const attention = Array.isArray(m.attention) ? m.attention : [];
      if (attention.length) {
        const ul = el("ul", "attention");
        for (const a of attention) put(ul, el("li", "", a));
        put(li, ul);
      }
      put(li, actions("mission", m, m.title));
      put(list, li);
    }
    put(sec, list);
    if (s.more_missions > 0) put(sec, el("p", "muted", s.more_missions + " more " + (s.more_missions === 1 ? "mission is" : "missions are") + " not shown here."));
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
      put(row, el("span", "", r.channel), el("span", "status " + (r.status === "failed" ? "bad" : "good"), r.status), el("span", "", r.target), el("span", "", time(r.at)));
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
   * when nothing else changed only the "Updated" line follows it and every other node stays, with its focus, selection
   * and any click in progress. A real redraw gives the focus back to the button with the same key.
   */
  function paint() {
    const view = JSON.stringify([state ? Object.assign({}, state, { generated_at: 0 }) : null, ended, trouble, handoff, [...notes.entries()]]);
    if (view === shown) {
      if (meta && state && !ended) {
        const text = metaText(state);
        if (meta.textContent !== text) meta.textContent = text;
      }
      return;
    }
    shown = view;
    const active = document.activeElement;
    const focused = active && app.contains(active) && typeof active.getAttribute === "function" ? active.getAttribute("data-key") : null;
    keyed = new Map();
    meta = null;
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
      meta = el("p", "meta", metaText(state));
      main.push(meta);
      const warnings = Array.isArray(state.warnings) ? state.warnings : [];
      for (const w of warnings) main.push(el("p", "banner", w));
      if (notes.has("fleet:call")) main.push(note("fleet:call"));
      if (handoff) {
        const sec = el("section", "card");
        put(sec, el("h3", "", "Handoff notes: " + handoff.title), el("pre", "", handoff.text), button("Close", "Close the handoff notes", "", () => { handoff = null; paint(); }, "handoff:close"));
        main.push(sec);
      }
      main.push(needsCall(state), missions(state), receipts(state), resources(state));
      main.push(el("footer", "", "Loosening a lock asks for your confirmation. This page shows what Align's background service knows and keeps nothing itself."));
      app.replaceChildren(...main.filter(Boolean));
    }
    const again = focused ? keyed.get(focused) : null;
    if (again) again.focus();
  }

  async function start() {
    const m = /^#c=([a-f0-9]{32})$/.exec(location.hash);
    history.replaceState(null, "", "/ui");
    if (!m) return end("This page needs a fresh link. Run align open in your terminal.");
    try {
      const r = await api("POST", "/ui/session", { code: m[1] });
      if (r.status !== 200 || typeof r.json.token !== "string") return end("This link was already used or has expired. Run align open in your terminal for a new one.");
      token = r.json.token;
    } catch (err) {
      return end("Align's background service did not answer. Run align open in your terminal to try again.");
    }
    paint();
    poll();
  }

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

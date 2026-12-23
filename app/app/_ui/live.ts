"use client";
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { GoalPresence, LiveView } from "@/lib/v2/live";
import { apiActivity } from "./kit";

// The page's side of the live workspace (LIM-2503; the server is lib/v2/live.ts). One EventSource per workspace per tab,
// shared by every component that asks for it, opened while one is mounted. The stream says which of this person's views
// moved; each page reads its own views again (useLiveReload), so what it shows still comes from the reads it already
// makes, scoped like them. When the stream can't be had (a refusal, a proxy that drops it) the status is "off" and the
// pages keep today's behaviour: they read when they open, after an action, and Home's Since check.
//
// The first stream opens after the page's own reads: seconds later, or much later (a hidden tab, a refusal). What changed
// in between, or changed and changed back, is known to nobody, so the page reads its views once more when it goes live.
//
// Only a tab on screen holds a stream. A browser opens at most six connections to one HTTP/1.1 address (a self-hosted
// Align), over all its tabs, and a stream keeps its connection for as long as it is open: with six tabs' streams the next
// page would not open and a pressed Hold would wait unsent. Shown again, a tab says which event it had last and is told
// what moved meanwhile.

export type LiveStatus = "connecting" | "live" | "reconnecting" | "off";
export type { GoalPresence, LiveView };

interface Hub {
  ws: string;
  es: EventSource | null;
  refs: number;
  status: LiveStatus;
  presence: GoalPresence[] | null;
  lastId: string | null;
  tries: number;
  retry: ReturnType<typeof setTimeout> | null;
  down: ReturnType<typeof setTimeout> | null;
  listeners: Set<(views: LiveView[] | "all") => void>;
  watchers: Set<() => void>;
  snap: { status: LiveStatus; presence: GoalPresence[] | null };
}
const hubs = new Map<string, Hub>();
const MAX_TRIES = 6;

function notify(h: Hub) {
  h.snap = { status: h.status, presence: h.presence };
  for (const w of h.watchers) w();
}
function setStatus(h: Hub, s: LiveStatus) {
  if (h.status === s) return;
  h.status = s;
  notify(h);
}
function emit(h: Hub, views: LiveView[] | "all") {
  if (views !== "all" && !views.length) return;
  for (const l of h.listeners) l(views);
}

function open(h: Hub) {
  if (typeof EventSource === "undefined") return setStatus(h, "off");
  const q = h.lastId ? `?last_event_id=${encodeURIComponent(h.lastId)}` : "";
  const es = new EventSource(`/api/v2/workspaces/${encodeURIComponent(h.ws)}/stream${q}`);
  h.es = es;
  const take = (e: MessageEvent) => {
    if (e.lastEventId) h.lastId = e.lastEventId;
    try {
      return JSON.parse(e.data) as { views?: LiveView[]; presence?: GoalPresence[] | null; resync?: boolean; status?: number };
    } catch {
      return {};
    }
  };
  es.addEventListener("hello", (e) => {
    const first = !h.lastId;
    const d = take(e as MessageEvent);
    h.tries = 0;
    if (h.down) clearTimeout(h.down);
    h.down = null;
    h.presence = d.presence ?? null;
    h.status = "live";
    notify(h);
    emit(h, d.resync || first ? "all" : (d.views ?? []));
  });
  es.addEventListener("change", (e) => {
    const d = take(e as MessageEvent);
    if (d.presence !== undefined) {
      h.presence = d.presence;
      notify(h);
    }
    emit(h, d.views ?? []);
  });
  es.addEventListener("gone", () => {
    // Signed out or no longer in the workspace: every page reads again and shows what its read now says.
    close(h);
    h.presence = null;
    setStatus(h, "off");
    emit(h, "all");
  });
  es.onerror = () => {
    if (es.readyState === EventSource.CONNECTING) {
      // The browser reconnects by itself and sends Last-Event-ID; say so only if it takes more than a moment.
      if (!h.down) h.down = setTimeout(() => setStatus(h, "reconnecting"), 1500);
      return;
    }
    // Closed for good (a refusal or a server that went away): try again a few times, slower each time, then stay off.
    // After the second failure the page says that it doesn't update by itself, which is true until a try succeeds.
    es.close();
    h.es = null;
    if (h.tries >= MAX_TRIES) {
      h.presence = null;
      return setStatus(h, "off");
    }
    setStatus(h, h.tries ? "off" : "reconnecting");
    const wait = Math.min(30_000, 1000 * 2 ** h.tries++);
    h.retry = setTimeout(() => {
      h.retry = null;
      if (h.refs > 0) open(h);
    }, wait);
  };
}

function close(h: Hub) {
  h.es?.close();
  h.es = null;
  if (h.retry) clearTimeout(h.retry);
  if (h.down) clearTimeout(h.down);
  h.retry = h.down = null;
}

function hubFor(ws: string): Hub {
  let h = hubs.get(ws);
  if (!h) {
    h = { ws, es: null, refs: 0, status: "connecting", presence: null, lastId: null, tries: 0, retry: null, down: null, listeners: new Set(), watchers: new Set(), snap: { status: "connecting", presence: null } };
    hubs.set(ws, h);
  }
  return h;
}
/** The first stream opens once the page's own reads have been quiet for QUIET_LOOKS looks in a row, one second when the
 *  page has nothing else to do (or after OPEN_LATEST_MS at the latest): it never competes with them, and "the network is
 *  idle" still means the page has loaded (a stream is one long request). Looks and not the clock, since a slow computer
 *  can spend that second drawing the page. */
const LOOK_MS = 200;
const QUIET_LOOKS = 5;
const OPEN_LATEST_MS = 8000;
/** Count every fetch the page makes (some reads don't go through api()), so "quiet" means the whole page is quiet. */
let fetchCounted = false;
function countFetches() {
  if (fetchCounted || typeof window === "undefined" || typeof window.fetch !== "function") return;
  fetchCounted = true;
  const real = window.fetch.bind(window);
  window.fetch = (...args: Parameters<typeof fetch>) => {
    if (apiActivity.inApiFetch > 0) return real(...args);
    apiActivity.inflight++;
    let handedOff = false;
    try {
      const promise = real(...args);
      handedOff = true;
      return promise.finally(() => {
        apiActivity.inflight = Math.max(0, apiActivity.inflight - 1);
        apiActivity.settledAt = Date.now();
      });
    } finally {
      if (!handedOff) {
        apiActivity.inflight = Math.max(0, apiActivity.inflight - 1);
        apiActivity.settledAt = Date.now();
      }
    }
  };
}
/** Open the stream once the page has come to rest, if its tab is on screen. */
function start(h: Hub) {
  if (document.hidden) return;
  const began = Date.now();
  let quiet = 0;
  const tick = () => {
    h.retry = null;
    if (h.refs <= 0) return;
    quiet = apiActivity.inflight === 0 && Date.now() - apiActivity.settledAt >= LOOK_MS ? quiet + 1 : 0;
    if (quiet >= QUIET_LOOKS || Date.now() - began >= OPEN_LATEST_MS) open(h);
    else h.retry = setTimeout(tick, LOOK_MS);
  };
  h.retry = setTimeout(tick, LOOK_MS);
}
/** The tab was hidden, or the person came back to it. */
function onTab() {
  for (const h of hubs.values()) {
    if (document.hidden) close(h);
    else if (h.refs > 0 && !h.es && !h.retry) {
      h.tries = 0;
      if (h.lastId) open(h);
      else start(h);
    }
  }
}
let tabWatched = false;
function watchTab() {
  if (tabWatched) return;
  tabWatched = true;
  document.addEventListener("visibilitychange", onTab);
  window.addEventListener("focus", onTab); // a window beside another one is never hidden
}
function acquire(h: Hub) {
  countFetches();
  watchTab();
  h.refs++;
  if (h.refs === 1 && !h.es && !h.retry) start(h);
}
function release(h: Hub) {
  h.refs--;
  if (h.refs > 0) return;
  // A page change mounts the next page's hook right after this one unmounts: keep the stream for that moment.
  setTimeout(() => {
    if (h.refs > 0) return;
    close(h);
    hubs.delete(h.ws);
  }, 1000);
}

const OFF = { status: "off" as LiveStatus, presence: null };
// The server render and the first client render, before the stream opens: "Connecting", not "Updates when you act or
// reload", so a page that is about to go live never first says it won't (LIM-2513 journey pass).
const CONNECTING = { status: "connecting" as LiveStatus, presence: null };

/** The live status and presence for a workspace; holds the stream open while mounted. `ws` null: nothing. */
export function useLive(ws: string | null): { status: LiveStatus; presence: GoalPresence[] | null } {
  useEffect(() => {
    if (!ws) return;
    const h = hubFor(ws);
    acquire(h);
    return () => release(h);
  }, [ws]);
  return useSyncExternalStore(
    (cb) => {
      if (!ws) return () => undefined;
      const h = hubFor(ws);
      h.watchers.add(cb);
      return () => h.watchers.delete(cb);
    },
    () => (ws ? hubFor(ws).snap : OFF),
    () => (ws ? CONNECTING : OFF),
  );
}

/** Read again when one of `views` moves for this person (or everything must be read again). Holds the stream open. */
export function useLiveReload(ws: string | null, views: readonly LiveView[], reload: () => void) {
  const fn = useRef(reload);
  useEffect(() => {
    fn.current = reload;
  }, [reload]);
  const key = views.join(",");
  useEffect(() => {
    if (!ws) return;
    const h = hubFor(ws);
    acquire(h);
    const want = new Set(key.split(","));
    const l = (moved: LiveView[] | "all") => {
      if (moved === "all" || moved.some((v) => want.has(v))) fn.current();
    };
    h.listeners.add(l);
    return () => {
      h.listeners.delete(l);
      release(h);
    };
  }, [ws, key]);
}

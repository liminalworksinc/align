"use client";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { cloneElement, isValidElement, useCallback, useEffect, useId, useRef, useState, type ReactNode, type Ref } from "react";
import { ActionStatus, keepPlace, pressed } from "./action-status";
import { ThemeSettingCompact } from "./ds";
import { LiveMark } from "./home/presence";
import { useLive } from "./live";
import { useMenuCounts } from "./menu-counts";
import { ProposeControl } from "./propose";
import { setSignedOut, SignedOut, useSignedOut } from "./signed-out";
import { useWishReturn } from "./wish";
import { ERROR_RETRY } from "./words";
import { MenuCount, resolveWorkspaceNav, WorkspaceSubNav, type MenuCounts, type RailPillar } from "./workspace-subnav";

// Shared client pieces for the goal sessions web app: the API helper, a data hook, layout and form controls.

/** Full-page navigation within the app (a fresh load after sign-in, sign-out or a workspace switch). */
export function go(path: string) {
  window.location.assign(new URL(path, window.location.origin).href);
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** A server message as a sentence for a "Not recorded. …" line: ending in a full stop, so a short message never runs
 *  into the next sentence (c9 sweep). Its first letter is left as the server wrote it: a refusal can open with a
 *  person's name as they wrote it ("carol already decided not yet, …"), which the card spells the same way (E2E-WEB
 *  cycle 12 C12-1). */
export function sentence(message: string): string {
  const s = message.trim();
  return /[.!?…]["”]?$/.test(s) ? s : `${s}.`;
}

export function labelledFieldError(message: string | null, field: string, label: string): string | null {
  return message?.startsWith(`${field} `) ? sentence(`${label}${message.slice(field.length)}`) : null;
}

/** Reads and writes in flight through api(), and when the last one settled: the live stream (_ui/live.ts) opens once
 *  the page's own reads have gone quiet, so it never competes with them. `inApiFetch` prevents live.ts's window.fetch
 *  wrapper from double-counting requests already tracked here. */
export const apiActivity = { inflight: 0, settledAt: 0, inApiFetch: 0, writing: 0, wroteAt: 0 };

/** How long after one of the page's own writes a move on the live stream is taken as that write's echo. */
const OWN_WRITE_MS = 3000;

/** True while the page is writing through api(), and for a moment after: the workspace's stream reports the person's
 *  own writes like anyone else's, and a list that marks what others changed (_ui/fresh.ts) must not mark those. A
 *  forecast (…/preview) is a POST that records nothing, so it doesn't count. */
export function ownWriteRecent(): boolean {
  return apiActivity.writing > 0 || Date.now() - apiActivity.wroteAt < OWN_WRITE_MS;
}

export async function api<T = unknown>(path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }): Promise<T> {
  const write = (init?.method ?? (init?.body !== undefined ? "POST" : "GET")) !== "GET" && !path.endsWith("/preview");
  apiActivity.inflight++;
  if (write) apiActivity.writing++;
  try {
    return await apiCall<T>(path, init);
  } finally {
    apiActivity.inflight = Math.max(0, apiActivity.inflight - 1);
    apiActivity.settledAt = Date.now();
    if (write) {
      apiActivity.writing = Math.max(0, apiActivity.writing - 1);
      apiActivity.wroteAt = Date.now();
    }
  }
}

async function apiCall<T>(path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }): Promise<T> {
  apiActivity.inApiFetch++;
  let pending: Promise<Response>;
  try {
    pending = fetch(path, {
      method: init?.method ?? (init?.body !== undefined ? "POST" : "GET"),
      headers: { ...(init?.body !== undefined ? { "content-type": "application/json" } : {}), ...init?.headers },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
      credentials: "same-origin",
    });
  } finally {
    apiActivity.inApiFetch--;
  }
  // The browser's own words for no answer ("Failed to fetch") say nothing to a person.
  const res = await pending.catch(() => {
    throw new Error("Align could not be reached. Try again.");
  });
  if (res.ok || res.status === 401) setSignedOut(!res.ok);
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string; code?: string };
  if (!res.ok) {
    throw new ApiError(res.status, data.error ?? data.code ?? "error", data.message ?? `Something went wrong (${res.status}).`);
  }
  return data as T;
}

export function useApi<T>(path: string | null) {
  const [state, setState] = useState<{
    path: string | null;
    data: T | null;
    error: string | null;
    status: number | null;
    loading: boolean;
  }>({
    path,
    data: null,
    error: null,
    status: null,
    loading: path !== null,
  });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) return;
    let live = true;
    api<T>(path).then(
      (data) => live && setState({ path, data, error: null, status: null, loading: false }),
      (e: Error) =>
        live &&
        setState((s) => {
          const status = e instanceof ApiError ? e.status : null;
          const data = s.path === path ? s.data : null;
          // Signed out: what was read stays, and the page's frame says why nothing new comes.
          if (status === 401 && data) return s;
          // With no answer there is no status; the other try is the button beside it (ReadErr).
          return { path, data, error: status === null ? "Align could not be reached." : e.message, status, loading: false };
        }),
    );
    return () => {
      live = false;
    };
  }, [path, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  if (path === null) {
    return { data: null as T | null, error: null as string | null, status: null as number | null, loading: false, reload };
  }
  if (state.path !== path) {
    return { data: null as T | null, error: null as string | null, status: null as number | null, loading: true, reload };
  }
  return { data: state.data, error: state.error, status: state.status, loading: state.loading, reload };
}

/** Run an action, keep its error for display, reload afterwards. A 403 reauth_required (the action needs a sign-in from
 *  the last 15 minutes) is kept as `reauth` instead, with its message, so the page can show <SignInAgain>. What it did
 *  is shown and read out, and the keyboard keeps its place (action-status.tsx): `said` is the line to show (a function of
 *  the answer, or null for none; left out, "Done: <the button's words>."). `keep` (wish.ts) is for an action that is kept
 *  through a sign-in: when it has ended, the page goes to the sign-in page. Without it the page stays, with what was
 *  typed, and its frame offers the sign-in. `next`: a selector of what takes the button's place for the keyboard. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reauth, setReauth] = useState<string | null>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>, after?: () => void, { said, keep, next }: { said?: string | null | ((answer: T) => string); keep?: () => void; next?: string } = {}) => {
    const ended = pressed();
    setBusy(true);
    setError(null);
    setReauth(null);
    try {
      const answer = await fn();
      after?.();
      ended(true, typeof said === "function" ? said(answer) : said, next);
      return true;
    } catch (e) {
      if (keep && e instanceof ApiError && e.status === 401) {
        keep();
        go(`/app/sign-in?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
      }
      if (e instanceof ApiError && e.code === "reauth_required") setReauth(e.message);
      else setError((e as Error).message);
      ended(false);
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run, setError, reauth, setReauth };
}

export interface WsSummary {
  id: string;
  name: string;
  role: "owner" | "member" | "viewer";
  is_sample?: boolean;
  teams: { id: string; name: string; role: "lead" | "member" }[];
}

/** The menu's three parts. The tabs of each are in WorkspaceSubNav, above <main>. */
const menuItems = (ws: string): { pillar: RailPillar; href: string; label: string }[] => [
  { pillar: "home", href: `/app/w/${ws}`, label: "Home" },
  { pillar: "agents", href: `/app/w/${ws}/sessions`, label: "Agents" },
  { pillar: "spend", href: `/app/w/${ws}/spend`, label: "Spend" },
];

const LEFT_KEY = "align.signed-out";
/** The person signed out on purpose: this tab and this browser's other ones leave the page. */
export function leave() {
  try {
    localStorage.setItem(LEFT_KEY, String(Date.now()));
  } catch {}
  go("/app/sign-in");
}
async function signOut() {
  await fetch("/api/v2/auth/sign-out", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => undefined);
  leave();
}

/** On a page that doesn't update by itself just now, except Home, whose header says it. It comes and goes by itself, so it
 *  sits in the page's top margin, where it moves nothing a person is about to press. */
function NotLive({ ws }: { ws: string }) {
  const { status } = useLive(ws);
  const out = useSignedOut();
  if (out || (status !== "off" && status !== "reconnecting")) return null;
  return (
    <p className="relative h-0">
      <span className="absolute right-0 bottom-0.5 leading-none">
        <LiveMark status={status} />
      </span>
    </p>
  );
}

/** The "add a passkey" prompt under the top bar, for a person with no passkey who has not said "Not now". */
function PasskeyPrompt() {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  const notNow = () => {
    setOpen(false);
    void fetch("/api/v2/account/passkey-prompt", { method: "DELETE", credentials: "same-origin" }).catch(() => undefined);
  };
  return (
    <div id="passkey-prompt" className="flex flex-wrap items-center gap-3 border-b border-(--line) bg-(--bg-raised) px-6 py-2 text-[14px] text-(--text-2) max-sm:px-4">
      {/* Below 640px (sm) the prompt is one short line, so it takes less of a phone's first screen. */}
      <span className="flex-1 max-sm:hidden">Add a passkey to sign in with your fingerprint, face or device PIN instead of an email code. A passkey can&apos;t be phished.</span>
      <span className="flex-1 sm:hidden">Sign in with a passkey instead of an email code.</span>
      <Link href="/app/account#passkeys" className="inline-flex min-h-[44px] items-center font-medium text-(--accent-text) hover:underline sm:min-h-0">
        Add a passkey
      </Link>
      <button type="button" onClick={notNow} className="inline-flex min-h-[44px] items-center text-(--text-2) hover:text-(--text-1) sm:min-h-0">
        Not now
      </button>
    </div>
  );
}

const navLink = (on: boolean) =>
  `flex min-h-[36px] items-center rounded-(--radius-s) px-2.5 text-[14px] outline-none focus-visible:ring-2 focus-visible:ring-(--focus) max-lg:min-h-[44px] ${
    on ? "bg-(--accent-soft) font-medium text-(--text-1) shadow-[inset_2px_0_0_var(--accent-text)]" : "text-(--text-2) hover:bg-(--bg-raised) hover:text-(--text-1)"
  }`;

/** The workspace switcher: the native select, so its list never runs off a narrow window. */
function WsSwitch({ ws, list }: { ws?: string; list: WsSummary[] }) {
  return (
    <select
      aria-label="Switch workspace"
      className="min-h-[36px] w-full min-w-0 rounded-(--radius-s) border border-(--edge) bg-(--bg-inset) px-2 text-[14px] text-(--text-1) max-lg:min-h-[44px]"
      value={ws ?? ""}
      onChange={(e) => {
        go(e.target.value ? `/app/w/${e.target.value}` : "/app");
      }}
    >
      <option value="">All workspaces</option>
      {list.map((w) => (
        <option key={w.id} value={w.id}>
          {w.name}
        </option>
      ))}
    </select>
  );
}

function NavBody({
  ws,
  pillar,
  activeTab,
  list,
  me,
  current,
  counts,
}: {
  ws?: string;
  pillar: RailPillar | null;
  activeTab?: string;
  list: WsSummary[] | null;
  me: { id?: string; name: string; email: string };
  current?: WsSummary;
  counts: MenuCounts | null;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {list && list.length > 0 && (
        <div className="flex flex-col gap-1">
          <WsSwitch ws={ws} list={list} />
          {current && <p className="px-1 font-mono text-[11px] uppercase tracking-[0.1em] text-(--text-3)">You are {current.role === "owner" ? "an owner" : `a ${current.role}`}</p>}
        </div>
      )}
      {ws && (
        <nav aria-label="Primary" className="flex flex-col gap-0.5">
          {menuItems(ws).map((item) => (
            <Link key={item.pillar} href={item.href} data-rail={item.pillar} aria-current={pillar === item.pillar ? "page" : undefined} className={navLink(pillar === item.pillar)}>
              {item.label}
              {item.pillar === "home" && <MenuCount n={counts?.needs} more={counts?.partial} what={counts?.needs === 1 ? "thing needs you" : "things need you"} />}
            </Link>
          ))}
        </nav>
      )}
      {/* One way to change the plan from anywhere (ruling eaa5cf92 item 10). People propose; viewers can't. */}
      {ws && current && current.role !== "viewer" && (
        <ProposeControl
          ws={ws}
          me={me.id}
          noGoals={counts?.noGoals}
          className="inline-flex min-h-[36px] w-full items-center justify-center rounded-(--radius-s) border border-(--line-strong) px-3 text-[14px] font-medium text-(--text-1) hover:bg-(--bg-raised) max-lg:min-h-[44px]"
        />
      )}
      <div className="mt-auto flex flex-col gap-0.5 border-t border-(--line) pt-3">
        {ws ? (
          <Link href={`/app/w/${ws}/people`} aria-current={pillar === "people" ? "page" : undefined} className={navLink(pillar === "people")}>
            People
          </Link>
        ) : (
          // Under Agents in a workspace; here they have no other way in.
          <>
            <Link href="/app/inbox" prefetch={false} aria-current={activeTab === "Teammate requests" ? "page" : undefined} className={navLink(activeTab === "Teammate requests")}>
              Teammate requests
            </Link>
            <Link href="/app/devices" aria-current={activeTab === "Your computers" ? "page" : undefined} className={navLink(activeTab === "Your computers")}>
              Your computers
            </Link>
          </>
        )}
        <Link href="/app/account" aria-current={pillar === "account" ? "page" : undefined} className={navLink(pillar === "account")}>
          Account
        </Link>
        <button type="button" onClick={signOut} className={`${navLink(false)} w-full text-left`}>
          Sign out
        </button>
        <p className="truncate px-2.5 pt-1 text-[13px] text-(--text-3)" title={me.email}>
          {me.name}
        </p>
        <div className="px-1 pt-2">
          <ThemeSettingCompact />
        </div>
      </div>
    </div>
  );
}

/** Page frame (LIM-2472 concept A): a dense left rail at 1024px and up (workspace switcher, Home, Agents and Spend,
 *  compact footer); below that a top bar with a Menu button that opens the same navigation as a sheet.
 *  Every bar wraps and a word longer than its line breaks, so no /app page scrolls sideways at 390 or 320.
 *  Your computers and Teammate requests live outside /app/w/<ws>: opened from a workspace, their address names it and the
 *  frame keeps its menu. */
export function Shell({ me, ws: page, tab, children }: { me: { id?: string; name: string; email: string; signedInAt?: string; passkeyPrompt?: boolean }; ws?: string; tab?: string; children: ReactNode }) {
  useWishReturn(me, go);
  const pathname = usePathname();
  const { pillar, activeTab } = resolveWorkspaceNav(tab, pathname);
  const list = useApi<{ workspaces: WsSummary[] }>("/api/v2/workspaces");
  const named = useSearchParams().get("workspace_id");
  const from = named && /^ws_[A-Za-z0-9_-]{1,90}$/.test(named) && (!list.data || list.data.workspaces.some((w) => w.id === named)) ? named : undefined;
  const ws = page ?? from;
  const current = list.data?.workspaces.find((w) => w.id === ws);
  const counts = useMenuCounts(ws, me.id);
  useEffect(() => {
    const on = (e: StorageEvent) => e.key === LEFT_KEY && go("/app/sign-in");
    window.addEventListener("storage", on);
    return () => window.removeEventListener("storage", on);
  }, []);
  const [menu, setMenu] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  // The sheet takes focus when it opens (its first control) and gives it back to Menu when it closes; Escape closes it.
  useEffect(() => {
    if (!menu) return;
    sheet.current?.querySelector<HTMLElement>("a[href], button, select")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMenu(false);
      menuBtn.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menu]);
  return (
    <div className="min-h-screen bg-(--bg-page) text-(--text-1) lg:flex">
      <a
        href="#content"
        className="sr-only rounded-(--radius-s) border border-(--line-strong) bg-(--bg-overlay) px-4 py-3 text-[15px] font-medium text-(--text-1) focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[80] focus:outline-2 focus:outline-offset-2 focus:outline-(--focus)"
      >
        Skip to the page
      </a>
      <aside className="sticky top-0 hidden h-screen w-[232px] shrink-0 flex-col gap-5 overflow-y-auto border-r border-(--line) bg-(--bg-inset) px-3 py-4 lg:flex">
        <Link href="/app" className="px-2 font-display text-[26px] leading-none text-(--text-1)">
          Align
        </Link>
        <NavBody ws={ws} pillar={pillar} activeTab={activeTab} list={list.data?.workspaces ?? null} me={me} current={current} counts={counts} />
      </aside>
      <div className="min-w-0 flex-1">
        <SignedOut me={me} check={list.reload} />
        <header className="flex items-center gap-3 border-b border-(--line) bg-(--bg-inset) px-4 py-2 lg:hidden">
          <Link href="/app" className="font-display text-[24px] leading-none text-(--text-1)">
            Align
          </Link>
          <span className="min-w-0 flex-1 truncate text-[14px] text-(--text-2)">{current?.name ?? ""}</span>
          <button
            ref={menuBtn}
            type="button"
            aria-expanded={menu}
            aria-controls="ca-menu"
            onClick={() => setMenu((m) => !m)}
            className="inline-flex min-h-[44px] items-center rounded-(--radius-s) border border-(--line-strong) px-3 text-[14px] text-(--text-1)"
          >
            {menu ? "Close" : "Menu"}
          </button>
        </header>
        {menu && (
          // A link in the sheet closes it, so the page it opens starts with the navigation folded away.
          <div
            id="ca-menu"
            role="region"
            aria-label="Menu"
            ref={sheet}
            onClick={(e) => (e.target as HTMLElement).closest("a") && setMenu(false)}
            className="flex flex-col border-b border-(--line) bg-(--bg-inset) px-3 py-3 lg:hidden"
            data-menu-sheet
          >
            <NavBody ws={ws} pillar={pillar} activeTab={activeTab} list={list.data?.workspaces ?? null} me={me} current={current} counts={counts} />
          </div>
        )}
        {me.passkeyPrompt && <PasskeyPrompt />}
        {ws && <WorkspaceSubNav ws={ws} pillar={pillar} activeTab={activeTab} isOwner={current?.role === "owner"} counts={counts} />}
        <main id="content" tabIndex={-1} className="mx-auto max-w-[1280px] px-6 py-5 outline-none [overflow-wrap:anywhere] max-sm:px-4 max-sm:py-4 lg:pb-32">
          {ws && tab !== "Home" && <NotLive ws={ws} />}
          {children}
        </main>
      </div>
      <ActionStatus />
    </div>
  );
}

/** Sign out, then open the sign-in page with `email` filled in, coming back to `next` afterwards. */
export async function signInAgain(next: string, email: string) {
  await fetch("/api/v2/auth/sign-out", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => undefined);
  go(`/app/sign-in?${new URLSearchParams({ next, email })}`);
}

/** The recent-sign-in prompt (device approval, app consent, and any action answered 403 reauth_required): sign out,
 *  then sign in again and come back to `next`. `keep` runs first, to keep what the person asked for (wish.ts). */
export function SignInAgain({ me, next, children, keep, cancel }: { me: { email: string }; next: string; children: ReactNode; keep?: () => void; cancel?: () => void }) {
  const [busy, setBusy] = useState(false);
  const again = async () => {
    setBusy(true);
    keep?.();
    await signInAgain(next, me.email);
  };
  return (
    <Card>
      <p role="alert" tabIndex={-1} data-notice="sign-in" className="mb-3 rounded-(--radius-s) text-[16px] text-zinc-800 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-(--focus)">
        {children}
      </p>
      <div className="flex flex-wrap gap-2">
        <Btn onClick={() => void again()} disabled={busy}>
          Sign in again
        </Btn>
        {cancel && (
          <Btn kind="secondary" onClick={cancel}>
            Cancel
          </Btn>
        )}
      </div>
    </Card>
  );
}

export function Card({ title, children, actions }: { title?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="mb-5 rounded-[14px] border border-zinc-200 bg-white p-5">
      {(title || actions) && (
        <div className="mb-3 flex flex-wrap items-center gap-3">
          {title && <h2 className="text-[18px] font-semibold text-zinc-900">{title}</h2>}
          {actions && <div className="ml-auto flex gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/** An action button. A long label wraps between words instead of running past its container (max-w-full), at any
 *  width. Below 640px every button is at least 44px tall, a phone's tap target: the root font is 15px, so rem-based
 *  heights (min-h-11 is 41.25px here) fall short, and the height is in px (main #44). The transition names its
 *  properties: `transition` and `transition-colors` also animate outline-color, so the focus ring would fade in from
 *  white. */
export function Btn({
  children,
  onClick,
  kind = "primary",
  disabled,
  type = "button",
  expanded,
  label,
  describedBy,
  ref,
}: {
  children: ReactNode;
  onClick?: () => void;
  kind?: "primary" | "secondary" | "danger";
  disabled?: boolean;
  type?: "button" | "submit";
  /** For a button that shows or hides something: whether it is showing (aria-expanded). */
  expanded?: boolean;
  /** Its accessible name where several buttons share their words ("Hold: <goal>"): it starts with the words shown. */
  label?: string;
  describedBy?: string;
  /** For a page that moves focus to the button (the change request's "Review this decision"). */
  ref?: Ref<HTMLButtonElement>;
}) {
  const k = {
    // The one primary action is wholeness pink (founder ruling 0e0f6774); orchid means in-between, never "do this".
    primary: "border-(--accent) bg-(--accent) text-(--text-on-accent) hover:border-(--accent-hover) hover:bg-(--accent-hover)",
    secondary: "border-(--edge) bg-(--bg-raised) text-(--text-1) hover:bg-(--bg-overlay)",
    danger: "border-(--st-declined) bg-transparent text-(--st-declined) hover:bg-(--st-declined-soft)",
  }[kind];
  return (
    <button
      ref={ref}
      type={type}
      onClick={onClick}
      disabled={disabled}
      aria-expanded={expanded}
      aria-label={label}
      aria-describedby={describedBy}
      className={`max-w-full rounded-[10px] border px-3.5 py-2 text-[15px] font-medium transition-[color,background-color,border-color,opacity] [overflow-wrap:normal] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus) disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px] ${k}`}
    >
      {children}
    </button>
  );
}

// Control edge 3:1 or more (--edge); 44px tall on phones, in px for the same reason as Btn.
const fieldClass = "w-full rounded-[10px] border border-(--edge) bg-zinc-50 px-3 py-2 text-[15px] text-zinc-900 max-sm:min-h-[44px]";

/** A labelled control. The label still wraps the control (a click on it focuses the control), but the control's
 *  accessible name is the label's text alone (aria-labelledby) and the hint is its description: a <select> named by a
 *  wrapping label would otherwise be read with every one of its options ("Role Member Viewer Owner"). */
export function Field({ label, children, hint, error }: { label: string; children: ReactNode; hint?: string; error?: string | null }) {
  const id = useId();
  const descriptions = [hint && `${id}-h`, error && `${id}-e`].filter(Boolean).join(" ");
  let control = children;
  if (isValidElement<{ "aria-label"?: string; "aria-labelledby"?: string; "aria-describedby"?: string; "aria-invalid"?: boolean }>(children)) {
    const needsLabel = !children.props["aria-label"] && !children.props["aria-labelledby"];
    if (needsLabel || error) {
      control = cloneElement(children, {
        ...(needsLabel ? { "aria-labelledby": `${id}-l` } : {}),
        ...(descriptions ? { "aria-describedby": [children.props["aria-describedby"], descriptions].filter(Boolean).join(" ") } : {}),
        ...(error ? { "aria-invalid": true } : {}),
      });
    }
  }
  return (
    <label className="mb-3 block">
      <span id={`${id}-l`} className="mb-1 block text-[14px] text-zinc-600">
        {label}
      </span>
      {control}
      {hint && (
        <span id={`${id}-h`} className="mt-1 block text-[13px] text-zinc-500">
          {hint}
        </span>
      )}
      {error && (
        <span id={`${id}-e`} role="alert" className="mt-1 block text-[14px] font-medium text-red-700">{error}</span>
      )}
    </label>
  );
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={fieldClass} />;
}

export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={fieldClass} />;
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={fieldClass} />;
}

export function Err({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p role="alert" className="my-2 text-[15px] font-medium text-(--st-declined)">
      {children}
    </p>
  );
}

/** A read (useApi) that failed: what the server said, or `children` for it, and another try where one can help. */
export function ReadErr({ read, children }: { read: { error: string | null; status: number | null; reload: () => void }; children?: ReactNode }) {
  if (!read.error) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-3">
      <Err>{children || read.error}</Err>
      {read.status !== 403 && read.status !== 404 && (
        <Btn
          kind="secondary"
          onClick={() => {
            keepPlace();
            read.reload();
          }}
        >
          {ERROR_RETRY}
        </Btn>
      )}
    </div>
  );
}

export function Note({ children }: { children: ReactNode }) {
  return <p className="my-2 rounded-(--radius-s) border border-(--line) bg-(--bg-inset) px-3 py-2 text-[14px] text-(--text-2)">{children}</p>;
}

export function Pill({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "violet" | "amber" | "red" | "green" }) {
  const t = {
    neutral: "text-(--text-2) border-(--edge)",
    violet: "text-(--accent-text) border-(--accent-text)",
    amber: "text-(--st-pending) border-(--st-pending)",
    red: "text-(--st-declined) border-(--st-declined)",
    green: "text-(--st-approved) border-(--st-approved)",
  }[tone];
  return <span className={`inline-flex max-w-full items-center rounded-full border px-2 py-0.5 font-mono text-[12px] tracking-[0.04em] [overflow-wrap:anywhere] ${t}`}>{children}</span>;
}

/** The footer of the sign-in and request-access cards: the public privacy policy and trust page (PRESEED-008). */
export function TrustLinks() {
  return (
    <p className="mt-5 text-[13px] text-zinc-500">
      <Link href="/privacy" className="underline">
        Privacy
      </Link>
      {" · "}
      <Link href="/trust" className="underline">
        Trust and security
      </Link>
    </p>
  );
}

/** A table on a phone (below 640px): each row becomes a block and each cell a line with its column name (the cell's
 *  data-label) on the left, so the table never scrolls sideways (LIM-2452's phone layout, PORT2-001). `whole` is a
 *  cell shown as its own line with no label (a row's name, its buttons). */
export const PHONE_TABLE = {
  table: "max-sm:block",
  head: "max-sm:sr-only",
  body: "max-sm:block",
  row: "max-sm:block max-sm:py-2",
  cell: "max-sm:flex max-sm:justify-between max-sm:gap-3 max-sm:py-0.5 max-sm:pr-0 max-sm:text-right max-sm:before:shrink-0 max-sm:before:text-left max-sm:before:text-[13px] max-sm:before:font-normal max-sm:before:text-zinc-500 max-sm:before:content-[attr(data-label)]",
  whole: "max-sm:block max-sm:py-0.5 max-sm:pr-0 max-sm:text-left",
};

export const Loading = () => <p className="text-[15px] text-(--text-2)">Loading…</p>;

/** Every time on a screen, one format (lib/v2/when.mts). */
export { when } from "@/lib/v2/when.mts";

/** A fragment can arrive before the section's data. Scroll when its target mounts. */
export function scrollToLinkedSection(section: HTMLElement | null) {
  if (!section || window.location.hash !== `#${section.id}`) return;
  requestAnimationFrame(() => {
    if (section.isConnected && window.location.hash === `#${section.id}`) section.scrollIntoView({ block: "start" });
  });
}

/** Estimated list cost, by the rule the MCP text uses too (Z5). */
export { usd } from "@/lib/v2/money.mts";

export function num(n: number) {
  return n.toLocaleString();
}

/** Lines or commas to a list. */
export const listOf = (s: string) =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

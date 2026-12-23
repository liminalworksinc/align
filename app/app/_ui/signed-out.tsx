"use client";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { api } from "./kit";

// Whether the last answer to this page said that its person is signed out (a 401). A page reads by itself, every minute,
// on the live stream and when its window comes back, so such a read must not take the page away: it stays as it is, with
// what the person typed, and its frame says so (kit's Shell).

let out = false;
const watchers = new Set<() => void>();
const watch = (cb: () => void) => {
  watchers.add(cb);
  return () => void watchers.delete(cb);
};

export function setSignedOut(now: boolean) {
  if (now === out) return;
  out = now;
  for (const w of watchers) w();
}

export const useSignedOut = () => useSyncExternalStore(watch, () => out, () => false);

/** The line over a page whose person is signed out. Signing in opens in a new tab, so nothing here is lost. When they
 *  come back to this tab `check` reads something, and the first read that is answered again takes the line away. Someone
 *  else who signed in meanwhile gets the page anew: what is on it was not read for them. */
export function SignedOut({ me, check }: { me: { id?: string; email: string }; check: () => void }) {
  const path = usePathname();
  const query = useSearchParams().toString();
  const out = useSignedOut();
  const was = useRef(false);
  useEffect(() => {
    if (!out) {
      if (was.current && me.id) api<{ user: { id: string } }>("/api/v2/me").then((r) => r.user.id === me.id || window.location.reload(), () => undefined);
      was.current = false;
      return;
    }
    was.current = true;
    const on = () => document.hidden || check();
    window.addEventListener("focus", on);
    document.addEventListener("visibilitychange", on);
    return () => {
      window.removeEventListener("focus", on);
      document.removeEventListener("visibilitychange", on);
    };
  }, [out, check, me.id]);
  if (!out) return null;
  return (
    <div data-signed-out className="sticky top-0 z-[60] flex flex-wrap items-center gap-x-3 border-b border-(--st-pending) bg-(--bg-raised) px-6 py-2 text-[14px] text-(--text-1) max-sm:px-4">
      <p role="alert" className="min-w-0">
        You are signed out. This page stays as it is, with what you typed.
      </p>
      <a
        href={`/app/sign-in?${new URLSearchParams({ next: query ? `${path}?${query}` : path, email: me.email })}`}
        target="_blank"
        rel="noopener"
        className="inline-flex min-h-[44px] items-center font-medium text-(--accent-text) underline underline-offset-2 lg:min-h-0"
      >
        Sign in again in a new tab
      </a>
    </div>
  );
}

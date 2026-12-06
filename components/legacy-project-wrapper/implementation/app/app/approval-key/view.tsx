"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Panel, ThemeSettingCompact } from "../_ui/ds";
import { Shell } from "../_ui/kit";
import { PAGE_H1 } from "../_ui/page-title";
import type { Me } from "../_ui/server";

type Pending = { device_name: string; key_id: string; replaces: string | null; expires_at: number };
type Failure = { message: string; signIn?: "required" | "again" };

const BTN_BASE =
  "inline-flex min-h-[36px] max-sm:min-h-[44px] items-center justify-center rounded-(--radius-s) border px-3.5 py-1.5 text-[14px] font-medium transition-[color,background-color,border-color,opacity] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus) disabled:cursor-not-allowed disabled:opacity-50";
const BTN_PRIMARY = `${BTN_BASE} border-(--accent) bg-(--accent) text-(--text-on-accent) hover:border-(--accent-hover) hover:bg-(--accent-hover)`;

const grouped = (id: string) => id.replace(/(.{4})(?=.)/g, "$1 ");

function failure(status: number, code: unknown): Failure {
  if (status === 401) return { message: "Sign in to verify Touch ID on this Mac.", signIn: "required" };
  if (status === 403 && code === "reauth_required") {
    return { message: "Sign in again to finish verifying this Mac. Nothing was saved.", signIn: "again" };
  }
  if (status === 503) return { message: "Requests between people are not available on this server yet." };
  if (status === 404) {
    return {
      message: "That verification code expired or was already used. Codes last 10 minutes. Run align on in your terminal to get a new one.",
    };
  }
  return { message: "Align couldn't verify this Mac. Run align on in your terminal to try again." };
}

export default function ApprovalKey({ code, me = null }: { code: string; me?: Me | null }) {
  const [pending, setPending] = useState<Pending>();
  const [error, setError] = useState<Failure>();
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const url = "/api/v2/v3/relay/approval-key/confirm";

  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`${url}?${new URLSearchParams({ code })}`, { cache: "no-store", signal: abort.signal });
        const body = await response.json().catch(() => null);
        if (abort.signal.aborted) return;
        if (response.ok) setPending(body as Pending);
        else setError(failure(response.status, body?.error));
      } catch {
        if (!abort.signal.aborted) setError({ message: "Align didn't answer. Reload this page or run align on in your terminal." });
      }
    })();
    return () => abort.abort();
  }, [code, url]);

  async function verify() {
    setBusy(true);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const body = await response.json().catch(() => null);
      if (response.ok) setDone(true);
      else setError(failure(response.status, body?.error));
    } catch {
      setError({ message: "No confirmation from Align. Reload this page or run align on in your terminal to check." });
    } finally {
      setBusy(false);
    }
  }

  const signIn = new URLSearchParams({ next: `/app/approval-key?${new URLSearchParams({ code })}` });
  if (error?.signIn === "again") signIn.set("reauth", "1");

  const content = (
    <div className="mx-auto max-w-2xl space-y-5">
      <header className="space-y-1.5">
        <h1 className={PAGE_H1}>Verify Touch ID on this Mac</h1>
        <p className="text-[15px] text-(--text-2)">
          Confirm this Mac so you can approve teammate requests directly on your desktop with Touch ID or your Mac password. Align only accepts desktop approvals signed by this verified Mac.
        </p>
      </header>

      {error && (
        <div className="space-y-3 rounded-(--radius-m) border border-(--st-declined)/40 bg-(--st-declined-soft) p-4">
          <p role="alert" className="text-[14px] font-medium text-(--text-1)">
            {error.message}
          </p>
          {error.signIn && (
            <div>
              <a className={BTN_PRIMARY} href={`/app/sign-in?${signIn}`}>
                {error.signIn === "again" ? "Sign in again" : "Sign in"}
              </a>
            </div>
          )}
        </div>
      )}

      {!pending && !error && (
        <p role="status" className="text-[15px] text-(--text-3)">
          Loading…
        </p>
      )}

      {pending && !error && !done && (
        <Panel eyebrow="Confirm computer" title={pending.device_name}>
          <div className="space-y-4">
            <p className="text-[14px] text-(--text-2)">
              Check that this is the Mac where you ran <code className="rounded bg-(--bg-inset) px-1.5 py-0.5 font-mono text-[13px] text-(--text-1)">align on</code>.
              {pending.replaces ? " Always-allowed rules approved on the earlier key for this Mac will stop now." : ""}
            </p>
            <details className="group/details text-[13px] text-(--text-2)">
              <summary className="inline-flex min-h-[32px] cursor-pointer list-none items-center gap-1.5 font-medium text-(--text-3) underline underline-offset-4 hover:text-(--text-1) [&::-webkit-details-marker]:hidden">
                <span aria-hidden="true" className="inline-block transition-transform group-open/details:rotate-90">
                  ▸
                </span>
                Technical details
              </summary>
              <dl className="mt-2 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-(--radius-s) border border-(--line) bg-(--bg-inset) p-2.5 font-mono text-[12px]">
                <dt className="text-(--text-3)">Key ID</dt>
                <dd className="break-all text-(--text-2)">
                  <code>{grouped(pending.key_id)}</code>
                </dd>
                {pending.replaces && (
                  <>
                    <dt className="text-(--text-3)">Replaces</dt>
                    <dd className="break-all text-(--text-2)">
                      <code>{grouped(pending.replaces)}</code>
                    </dd>
                  </>
                )}
              </dl>
            </details>
            <div>
              <button type="button" className={BTN_PRIMARY} disabled={busy} onClick={() => void verify()}>
                Verify this Mac
              </button>
            </div>
          </div>
        </Panel>
      )}

      {done && (
        <Panel>
          <p role="status" className="text-[15px] font-medium text-(--st-approved)">
            Verified. You can close this page and return to your Mac.
          </p>
        </Panel>
      )}
    </div>
  );

  if (me) {
    return <Shell me={me}>{content}</Shell>;
  }

  return (
    <div className="min-h-screen bg-(--bg-page) text-(--text-1)">
      <header className="border-b border-(--line) bg-(--bg-inset)">
        <div className="mx-auto flex max-w-2xl items-center justify-between gap-4 px-5 py-3">
          <Link href="/app" className="font-display text-[24px] leading-none text-(--text-1)">
            Align
          </Link>
          <ThemeSettingCompact />
        </div>
      </header>
      <main className="px-5 py-8">{content}</main>
    </div>
  );
}

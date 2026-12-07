"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Panel, StatusPill, ThemeSettingCompact } from "../_ui/ds";
import { Shell } from "../_ui/kit";
import { PAGE_H1 } from "../_ui/page-title";
import type { Me } from "../_ui/server";

type ApprovalAssurance = "touch-id" | "passkey" | "software-key";
type ApprovalKeyAlg = "ecdsa-p256" | "ed25519";
type Pending = {
  device_name: string;
  key_id: string;
  key_alg?: ApprovalKeyAlg;
  assurance?: ApprovalAssurance;
  replaces: string | null;
  expires_at: number;
};
type Failure = { message: string; signIn?: "required" | "again" };

const BTN_BASE =
  "inline-flex min-h-[36px] max-sm:min-h-[44px] items-center justify-center rounded-(--radius-s) border px-3.5 py-1.5 text-[14px] font-medium transition-[color,background-color,border-color,opacity] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus) disabled:cursor-not-allowed disabled:opacity-50";
const BTN_PRIMARY = `${BTN_BASE} border-(--accent) bg-(--accent) text-(--text-on-accent) hover:border-(--accent-hover) hover:bg-(--accent-hover)`;

const ASSURANCE_META: Record<
  ApprovalAssurance,
  {
    badgeKind: "approved" | "launched" | "pending";
    badgeLabel: string;
    heading: string;
    subtitle: string;
    button: string;
    done: string;
  }
> = {
  "touch-id": {
    badgeKind: "approved",
    badgeLabel: "Touch ID (Secure Enclave)",
    heading: "Verify Touch ID on this Mac",
    subtitle:
      "Confirm this Mac so you can approve teammate requests directly on your desktop with Touch ID or your Mac password. Align only accepts desktop approvals signed by this verified Mac.",
    button: "Verify this Mac",
    done: "Verified. You can close this page and return to your Mac.",
  },
  passkey: {
    badgeKind: "launched",
    badgeLabel: "Passkey (WebAuthn UV)",
    heading: "Verify passkey approval on this computer",
    subtitle:
      "Confirm this computer so you can approve teammate requests with a WebAuthn passkey (user verification required). Align only accepts approvals signed by this verified credential.",
    button: "Verify passkey for this computer",
    done: "Verified. You can close this page and return to your computer.",
  },
  "software-key": {
    badgeKind: "pending",
    badgeLabel: "Software key (TTY confirmation)",
    heading: "Verify software approval key on this computer",
    subtitle:
      "Confirm this computer so you can approve teammate requests in an interactive terminal with a local Ed25519 software key.",
    button: "Verify software key for this computer",
    done: "Verified. You can close this page and return to your terminal.",
  },
};

const grouped = (id: string) => id.replace(/(.{4})(?=.)/g, "$1 ");

function failure(status: number, code: unknown): Failure {
  if (status === 401) return { message: "Sign in to verify this computer's approval key.", signIn: "required" };
  if (status === 403 && code === "reauth_required") {
    return { message: "Sign in again to finish verifying this computer. Nothing was saved.", signIn: "again" };
  }
  if (status === 503) return { message: "Requests between people are not available on this server yet." };
  if (status === 404) {
    return {
      message: "That verification code expired or was already used. Codes last 10 minutes. Run align on in your terminal to get a new one.",
    };
  }
  return { message: "Align couldn't verify this computer. Run align on in your terminal to try again." };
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

  const assurance: ApprovalAssurance = pending?.assurance ?? "touch-id";
  const keyAlg: ApprovalKeyAlg = pending?.key_alg ?? "ecdsa-p256";
  const copy = ASSURANCE_META[assurance];
  const signIn = new URLSearchParams({ next: `/app/approval-key?${new URLSearchParams({ code })}` });
  if (error?.signIn === "again") signIn.set("reauth", "1");

  const content = (
    <div className="mx-auto max-w-2xl space-y-5">
      <header className="space-y-1.5">
        <h1 className={PAGE_H1}>{copy.heading}</h1>
        <p className="text-[15px] text-(--text-2)">{copy.subtitle}</p>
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
            {assurance === "software-key" && (
              <div className="rounded-(--radius-s) border border-(--st-pending)/40 bg-(--st-pending-soft) p-3 text-[13px] text-(--text-1)">
                This key is stored in software on disk (not a Secure Enclave). Approvals on this computer are confirmed in an interactive terminal rather than with Touch ID.
              </div>
            )}
            <p className="text-[14px] text-(--text-2)">
              Check that this key ID matches the one printed in your terminal when you ran <code className="rounded bg-(--bg-inset) px-1.5 py-0.5 font-mono text-[13px] text-(--text-1)">align on</code>.
              {pending.replaces ? " Always-allowed rules approved on the earlier key for this computer will stop now." : ""}
            </p>
            <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 rounded-(--radius-s) border border-(--line) bg-(--bg-inset) p-3 text-[13px]">
              <dt className="font-mono text-(--text-3)">Assurance</dt>
              <dd className="min-w-0">
                <StatusPill kind={copy.badgeKind} label={copy.badgeLabel} size="s" />
              </dd>
              <dt className="font-mono text-(--text-3)">Algorithm</dt>
              <dd className="font-mono text-(--text-2)">
                <code>{keyAlg === "ed25519" ? "ed25519" : "ecdsa-p256"}</code>
              </dd>
              <dt className="font-mono text-(--text-3)">Key ID</dt>
              <dd className="break-all font-mono font-medium text-(--text-1)">
                <code>{grouped(pending.key_id)}</code>
              </dd>
              {pending.replaces && (
                <>
                  <dt className="font-mono text-(--text-3)">Replaces</dt>
                  <dd className="break-all font-mono text-(--text-2)">
                    <code>{grouped(pending.replaces)}</code>
                  </dd>
                </>
              )}
            </dl>
            <div>
              <button type="button" className={BTN_PRIMARY} disabled={busy} onClick={() => void verify()}>
                {copy.button}
              </button>
            </div>
          </div>
        </Panel>
      )}

      {done && (
        <Panel>
          <p role="status" className="text-[15px] font-medium text-(--st-approved)">
            {copy.done}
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

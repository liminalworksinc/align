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
  key_alg?: ApprovalKeyAlg | string;
  assurance?: ApprovalAssurance | string | null;
  replaces: string | null;
  expires_at: number;
};
type Failure = { message: string; signIn?: "required" | "again" };

const BTN_BASE =
  "inline-flex min-h-[36px] max-sm:min-h-[44px] items-center justify-center rounded-(--radius-s) border px-3.5 py-1.5 text-[14px] font-medium transition-[color,background-color,border-color,opacity] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus) disabled:cursor-not-allowed disabled:opacity-50";
const BTN_PRIMARY = `${BTN_BASE} border-(--accent) bg-(--accent) text-(--text-on-accent) hover:border-(--accent-hover) hover:bg-(--accent-hover)`;

type AssuranceCopy = {
  badgeKind: "approved" | "launched" | "pending" | "draft";
  badgeLabel: string;
  heading: string;
  subtitle: string;
  button: string;
  done: string;
};

const ASSURANCE_META: Record<ApprovalAssurance, AssuranceCopy> = {
  "touch-id": {
    badgeKind: "approved",
    badgeLabel: "Touch ID (Secure Enclave)",
    heading: "Confirm Mac Touch ID approval key code",
    subtitle:
      "Confirm this verification code from your terminal to trust this Mac's Secure Enclave approval key. Future desktop approvals on this Mac will be signed locally with Touch ID or your Mac password.",
    button: "Confirm approval key code",
    done: "Approval key confirmed. You can close this page and return to your Mac.",
  },
  passkey: {
    badgeKind: "launched",
    badgeLabel: "Passkey (WebAuthn UV)",
    heading: "Confirm device approval key code",
    subtitle:
      "Confirm this verification code from your terminal to register this computer's approval key. Confirming this code does not run a browser WebAuthn ceremony; approvals will be signed by the key reported by your computer.",
    button: "Confirm approval key code",
    done: "Approval key confirmed. You can close this page and return to your computer.",
  },
  "software-key": {
    badgeKind: "pending",
    badgeLabel: "Software key (Ed25519 TTY)",
    heading: "Confirm software approval key code",
    subtitle:
      "Confirm this verification code from your terminal to register this computer's local Ed25519 software key. Approvals on this computer are confirmed in an interactive terminal rather than with Touch ID.",
    button: "Confirm approval key code",
    done: "Approval key confirmed. You can close this page and return to your terminal.",
  },
};

const DEFAULT_ASSURANCE_META: AssuranceCopy = {
  badgeKind: "draft",
  badgeLabel: "Unverified assurance",
  heading: "Confirm approval key code",
  subtitle:
    "Confirm this verification code from your terminal to register this computer's approval key. Confirming this code only trusts the key printed by your terminal and does not run a browser WebAuthn ceremony.",
  button: "Confirm approval key code",
  done: "Approval key confirmed. You can close this page and return to your computer.",
};

function assuranceMeta(assurance: ApprovalAssurance | string | null | undefined): AssuranceCopy {
  if (assurance === "touch-id" || assurance === "passkey" || assurance === "software-key") {
    return ASSURANCE_META[assurance];
  }
  return DEFAULT_ASSURANCE_META;
}

const grouped = (id: string) => id.replace(/(.{4})(?=.)/g, "$1 ");

function failure(status: number, code: unknown): Failure {
  if (status === 401) return { message: "Sign in to confirm this computer's approval key code.", signIn: "required" };
  if (status === 403 && code === "reauth_required") {
    return { message: "Sign in again to finish confirming this approval key code. Nothing was saved.", signIn: "again" };
  }
  if (status === 503) return { message: "Requests between people are not available on this server yet." };
  if (status === 404) {
    return {
      message: "That verification code expired or was already used. Codes last 10 minutes. Run align on in your terminal to get a new one.",
    };
  }
  return { message: "Align couldn't confirm this approval key code. Run align on in your terminal to try again." };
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

  const assurance = pending?.assurance;
  const keyAlg = pending?.key_alg ?? "unknown";
  const copy = assuranceMeta(assurance);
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
                <code>{keyAlg}</code>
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

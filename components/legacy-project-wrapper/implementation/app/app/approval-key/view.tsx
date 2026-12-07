"use client";

import { useEffect, useState } from "react";

type Pending = { device_name: string; key_id: string; replaces: string | null; expires_at: number };
type Failure = { message: string; signIn?: "required" | "again" };

const button = "rounded border border-zinc-400 px-3 py-2 disabled:opacity-50";
const grouped = (id: string) => id.replace(/(.{4})(?=.)/g, "$1 ");

function failure(status: number, code: unknown): Failure {
  if (status === 401) return { message: "Sign in to register this key.", signIn: "required" };
  if (status === 403 && code === "reauth_required") return { message: "Sign in again to register this key. Nothing was registered.", signIn: "again" };
  if (status === 503) return { message: "Requests between people are not available on this server yet." };
  if (status === 404) return { message: "No computer of yours is waiting for that code. Codes last 10 minutes. Run the command on your computer again for a new one." };
  return { message: "Align couldn't do that. Nothing was registered." };
}

export default function ApprovalKey({ code }: { code: string }) {
  const [pending, setPending] = useState<Pending>();
  const [error, setError] = useState<Failure>();
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const url = `/api/v2/v3/relay/approval-key/confirm`;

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
        if (!abort.signal.aborted) setError({ message: "Align didn't answer. Reload this page." });
      }
    })();
    return () => abort.abort();
  }, [code, url]);

  async function register() {
    setBusy(true);
    try {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
      const body = await response.json().catch(() => null);
      if (response.ok) setDone(true);
      else setError(failure(response.status, body?.error));
    } catch {
      setError({ message: "No confirmation from Align. Reload this page to see whether the key was registered." });
    } finally {
      setBusy(false);
    }
  }

  const signIn = new URLSearchParams({ next: `/app/approval-key?${new URLSearchParams({ code })}` });
  if (error?.signIn === "again") signIn.set("reauth", "1");

  return (
    <main className="mx-auto max-w-2xl space-y-5 px-5 py-8 text-zinc-900">
      <h1 className="text-3xl font-semibold">Register an approval key</h1>
      <p>An approval key lets one of your computers show you an approval window and prove to Align that you answered it. Align accepts a rule or an acceptance from that computer only when this key signed it.</p>
      {error && <div className="space-y-2 rounded border p-4">
        <p role="alert">{error.message}</p>
        {error.signIn && <a className={button} href={`/app/sign-in?${signIn}`}>{error.signIn === "again" ? "Sign in again" : "Sign in"}</a>}
      </div>}
      {!pending && !error && <p role="status">Loading…</p>}
      {pending && !error && !done && <section className="space-y-3 rounded border p-4">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          <dt>Computer</dt><dd className="break-all">{pending.device_name}</dd>
          <dt>Key</dt><dd className="break-all"><code>{grouped(pending.key_id)}</code></dd>
          {pending.replaces && <><dt>Replaces</dt><dd className="break-all"><code>{grouped(pending.replaces)}</code></dd></>}
        </dl>
        <p>Check that the key matches the one your computer printed. {pending.replaces ? "Rules signed with the key it replaces end now." : ""}</p>
        <button className={button} disabled={busy} onClick={() => void register()}>Register this key</button>
      </section>}
      {done && <p role="status">Registered. You can close this page and go back to your computer.</p>}
    </main>
  );
}

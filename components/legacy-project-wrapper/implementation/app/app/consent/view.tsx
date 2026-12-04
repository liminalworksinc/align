"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

type Kind = "message" | "plan";
type Decision = "allow_author" | "accept" | "deny" | "withdraw";
type RequestRow = {
  id: string;
  sender: string;
  recipient: string;
  target_session_id: string;
  target_epoch: number;
  kind: Kind;
  bytes: number;
  digest: string;
  status: "pending_consent" | "accepted_awaiting_payload" | "queued";
  author_allowed: boolean;
  recipient_accepted: boolean;
  consent_source?: "explicit_accept" | "standing_rule" | "same_owner" | null;
};
type Rule = { id: string; sender_id: string; kind: Kind; max_payload_bytes: number; expires_at: number };
type Inbox = { requests: RequestRow[]; rules: Rule[]; viewer: string };
type Failure = { message: string; signIn?: "required" | "again" };

const button = "rounded border border-zinc-400 px-3 py-2 disabled:opacity-50";
const requestStatus = {
  pending_consent: "Waiting for consent",
  accepted_awaiting_payload: "Waiting for the sender’s paired device",
  queued: "Queued, not yet delivered",
};

function failure(response: Response, code: unknown, writing: boolean): Failure {
  if (response.status === 401) return { message: "Sign in to open this inbox.", signIn: "required" };
  if (response.status === 403 && code === "reauth_required") {
    return { message: "Sign in again before changing consent. Your action was not saved; review it again after signing in.", signIn: "again" };
  }
  if (writing) return { message: "Align couldn’t apply the change. Reload the inbox to check the current state." };
  if (response.status === 404 || response.status === 403) {
    return { message: "This inbox is unavailable. Check that the local relay is enabled and you’re a member of this workspace." };
  }
  return { message: "The inbox couldn’t load. Reload to try again." };
}

function recipientConsent(row: RequestRow) {
  if (row.recipient_accepted || row.consent_source === "explicit_accept") return "Accepted by recipient";
  if (row.consent_source === "standing_rule") return "Covered by a recipient standing rule";
  if (row.sender === row.recipient) return "Same person for this local test; sending still requires authorization";
  return "Not yet accepted";
}

export default function ConsentInbox({ workspace }: { workspace: string }) {
  const [data, setData] = useState<Inbox>();
  const [error, setError] = useState<Failure>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const writeLock = useRef(false);
  const query = new URLSearchParams({ workspace_id: workspace });
  const next = `/app/consent?${query}`;
  const inboxUrl = `/api/v2/v3/consent?${query}`;

  useEffect(() => {
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]);
    void (async () => {
      try {
        const response = await fetch(inboxUrl, { cache: "no-store", signal });
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          if (!abort.signal.aborted) setError(failure(response, body?.error, false));
          return;
        }
        const inbox = await response.json() as Inbox;
        if (!abort.signal.aborted) setData(inbox);
      } catch {
        if (!abort.signal.aborted) setError({ message: "Align didn’t answer. Reload the inbox to try again." });
      }
    })();
    return () => abort.abort();
  }, [inboxUrl, refresh]);

  function reload() {
    setError(undefined);
    setData(undefined);
    setRefresh(version => version + 1);
  }

  async function write(path: string, method: "POST" | "DELETE", body: Record<string, unknown>, message: string) {
    if (!data || error || writeLock.current) return;
    writeLock.current = true;
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch(`/api/v2/v3/${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspace_id: workspace, ...body }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        const details = await response.json().catch(() => null);
        setData(undefined);
        setError(failure(response, details?.error, true));
        return;
      }
      // Browser writes can return receipt data. Never surface a grant, even to the author.
      setNotice(message);
      reload();
    } catch {
      setData(undefined);
      setError({ message: "No confirmation from Align. Reload to check whether the change was saved before trying again." });
    } finally {
      writeLock.current = false;
      setBusy(false);
    }
  }

  function decide(row: RequestRow, decision: Decision) {
    const messages: Record<Decision, string> = {
      allow_author: "Sending authorization recorded. This does not deliver the test item.",
      accept: "Receipt consent recorded. This does not authorize sending or start a turn.",
      deny: "Request denied.",
      withdraw: "Request withdrawn before delivery.",
    };
    void write(`consent/${encodeURIComponent(row.id)}`, "POST", { decision, digest: row.digest }, messages[decision]);
  }

  function addRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void write("standing-rules", "POST", {
      sender_id: String(form.get("sender") ?? "").trim(),
      kind: form.get("kind"),
      max_payload_bytes: Number(form.get("bytes")),
    }, "Receipt-only rule created.");
  }

  const signIn = new URLSearchParams({ next });
  if (error?.signIn === "again") signIn.set("reauth", "1");

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-5 py-8 text-zinc-900">
      <h1 className="text-3xl font-semibold">Consent inbox</h1>
      <p>Local rehearsal · Fixed test items only. Acceptance permits receipt; the author must separately authorize sending. The sender’s paired device must redeem a one-time grant before the item can be queued. Nothing here starts a turn.</p>
      {notice && <p role="status">{notice}</p>}
      {error && <div className="space-y-2 rounded border p-4">
        <p role="alert">{error.message}</p>
        <div className="flex flex-wrap gap-2">
          {error.signIn && <a className={button} href={`/app/sign-in?${signIn}`}>
            {error.signIn === "again" ? "Sign in again" : "Sign in"}
          </a>}
          <button className={button} onClick={reload}>Reload inbox</button>
        </div>
      </div>}
      {!data && !error && <p role="status">Loading inbox…</p>}
      {data && <>
        <section className="space-y-3" aria-labelledby="relay-requests" aria-busy={busy}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="relay-requests" className="text-xl font-medium">Requests before delivery</h2>
            <button className={button} disabled={busy} onClick={reload}>Reload inbox</button>
          </div>
          {data.requests.length === 0 && <p>No requests awaiting consent or delivery.</p>}
          {data.requests.some(row => row.consent_source !== undefined) && <p>Withdrawal is available only before delivery. It cannot recall an item already delivered.</p>}
          {data.requests.map(row => {
            const author = row.sender === data.viewer;
            const recipient = row.recipient === data.viewer && row.sender !== data.viewer;
            const pending = row.status === "pending_consent";
            // consent_source (including null) is present only on the companion API that supports withdrawal.
            const withdrawable = row.consent_source !== undefined
              && (pending || row.status === "accepted_awaiting_payload" || row.status === "queued");
            const canAcceptOrDeny = recipient && pending && !row.recipient_accepted
              && row.consent_source !== "explicit_accept" && row.consent_source !== "standing_rule";
            return (
              <article key={row.id} className="space-y-3 rounded border p-4">
                <h3 className="font-medium">{row.kind === "plan" ? "Test plan" : "Test message"} · {requestStatus[row.status]}</h3>
                <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
                  <dt>Sender</dt><dd className="break-all">{row.sender}{author ? " (you)" : ""}</dd>
                  <dt>Recipient</dt><dd className="break-all">{row.recipient}{row.recipient === data.viewer ? " (you)" : ""}</dd>
                  <dt>Target session</dt><dd className="break-all"><code>{row.target_session_id}</code> (epoch {row.target_epoch})</dd>
                  <dt>Size</dt><dd>{row.bytes} bytes</dd>
                  <dt>SHA-256</dt><dd className="break-all"><code>{row.digest}</code></dd>
                  <dt>Send consent</dt><dd>{row.author_allowed ? "Authorized by author" : "Not yet authorized"}</dd>
                  <dt>Receipt consent</dt><dd>{recipientConsent(row)}</dd>
                </dl>
                <div className="flex flex-wrap gap-2">
                  {author && pending && !row.author_allowed && <button className={button} disabled={busy} onClick={() => decide(row, "allow_author")}>Authorize sending</button>}
                  {canAcceptOrDeny && <>
                    <button className={button} disabled={busy} onClick={() => decide(row, "accept")}>Accept receipt</button>
                    <button className={button} disabled={busy} onClick={() => decide(row, "deny")}>Deny request</button>
                  </>}
                  {withdrawable && (author || (recipient && !canAcceptOrDeny)) && <button className={button} disabled={busy} onClick={() => decide(row, "withdraw")}>
                    {author ? "Withdraw request" : "Withdraw receipt consent"}
                  </button>}
                </div>
              </article>
            );
          })}
        </section>
        <section className="space-y-3" aria-labelledby="relay-rules" aria-busy={busy}>
          <h2 id="relay-rules" className="text-xl font-medium">Standing rules</h2>
          <p>Rules last 24 hours and cover receipt only, for one sender, kind and byte limit. Creating a rule is separate from accepting a request. A rule does not authorize sending or execution.</p>
          {data.rules.length === 0 ? <p>No active standing rules.</p> : <ul className="space-y-2">
            {data.rules.map(rule => <li key={rule.id} className="flex flex-wrap items-center gap-2 rounded border p-3">
              <span className="min-w-0 break-all">{rule.sender_id} · {rule.kind} · up to {rule.max_payload_bytes} bytes · expires <time dateTime={new Date(rule.expires_at).toISOString()}>{new Date(rule.expires_at).toLocaleString()}</time></span>
              <button className={button} disabled={busy} onClick={() => void write("standing-rules", "DELETE", { id: rule.id }, "Standing rule revoked. Items already delivered cannot be recalled.")}>Revoke rule</button>
            </li>)}
          </ul>}
          <form onSubmit={addRule} className="flex flex-wrap items-end gap-3">
            <label className="grid min-w-0 gap-1">Sender ID <input className="min-w-0 rounded border p-2" name="sender" required maxLength={96} pattern="[A-Za-z0-9_\-]+" /></label>
            <label className="grid gap-1">Kind <select className="rounded border p-2" name="kind"><option value="message">Message</option><option value="plan">Plan</option></select></label>
            <label className="grid gap-1">Max bytes <input className="w-24 rounded border p-2" name="bytes" type="number" min={1} max={4096} step={1} required /></label>
            <button className={button} disabled={busy}>Create receipt rule</button>
          </form>
        </section>
      </>}
    </main>
  );
}

"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

type Action = "message" | "review" | "change";
type Row = {
  id: string; role: "sender" | "recipient"; state: "pending_consent" | "accepted" | "deliverable"; held: boolean; held_by_you: boolean;
  person: { id: string; label: string }; action: Action; summary: string; digest: string; bytes: number; expires_at: number;
};
type Rule = { id: string; person_id: string; direction: "send" | "receive"; actions: Action[]; draft_branch: boolean; source: "browser" | "device" };
type Inbox = {
  workspace: { id: string; name: string }; account: { opted_in: boolean; held: boolean }; requests: Row[]; rules: Rule[];
  people: { id: string; label: string }[]; computers: { name: string; key_id: string }[];
};
type Failure = { message: string; signIn?: "required" | "again" };

const button = "rounded border border-zinc-400 px-3 py-2 disabled:opacity-50";
const ACTIONS: Action[] = ["change", "message", "review"];
const kind: Record<Action, string> = { message: "Message", review: "Review request", change: "Change request" };
const stateWords = {
  pending_consent: "Waiting for the recipient's answer",
  accepted: "Accepted. Waiting for the sender's computer to send it",
  deliverable: "Waiting for the recipient's computer to take it",
};

function failure(status: number, code: unknown, writing: boolean): Failure {
  if (status === 401) return { message: "Sign in to open this page.", signIn: "required" };
  if (status === 403 && code === "reauth_required") return { message: "Sign in again first. Your change was not saved.", signIn: "again" };
  if (status === 503) return { message: "Requests between people are not available on this server yet." };
  if (writing) return { message: "Align couldn't apply that. The list below shows the current state." };
  if (status === 404) return { message: "This page is not available. Check that you are a member of this workspace." };
  return { message: "The page couldn't load." };
}

export default function RelayInbox({ workspace }: { workspace: string }) {
  const [data, setData] = useState<Inbox>();
  const [error, setError] = useState<Failure>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const lock = useRef(false);
  const query = new URLSearchParams({ workspace_id: workspace });

  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`/api/v2/v3/relay/requests?${new URLSearchParams({ workspace_id: workspace })}`, { cache: "no-store", signal: abort.signal });
        const body = await response.json().catch(() => null);
        if (abort.signal.aborted) return;
        if (response.ok) setData(body as Inbox);
        else setError(failure(response.status, body?.error, false));
      } catch {
        if (!abort.signal.aborted) setError({ message: "Align didn't answer." });
      }
    })();
    return () => abort.abort();
  }, [workspace, refresh]);

  const reload = () => { setError(undefined); setRefresh((n) => n + 1); };

  async function write(path: string, method: "POST" | "DELETE", body: Record<string, unknown>, done: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch(`/api/v2/v3/relay/${path}`, {
        method, headers: { "content-type": "application/json" }, body: JSON.stringify({ workspace_id: workspace, ...body }),
      });
      if (response.ok) setNotice(done);
      else setError(failure(response.status, (await response.json().catch(() => null))?.error, true));
      setRefresh((n) => n + 1);
    } catch {
      setError({ message: "No confirmation from Align. The list below shows the current state." });
      setRefresh((n) => n + 1);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function addRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const direction = String(form.get("direction"));
    void write("rules", "POST", {
      person_id: String(form.get("person") ?? ""), direction, actions: ACTIONS,
      draft_branch: direction === "receive" && form.get("draft") === "on",
    }, "Rule saved.");
  }

  const signIn = new URLSearchParams({ next: `/app/relay?${query}` });
  if (error?.signIn === "again") signIn.set("reauth", "1");
  const name = (id: string) => data?.people.find((p) => p.id === id)?.label ?? id;

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-5 py-8 text-zinc-900">
      <h1 className="text-3xl font-semibold">Requests between people{data ? ` · ${data.workspace.name}` : ""}</h1>
      <p>A request goes from one person&apos;s computer to another&apos;s. Align holds only who, what kind, a size and a short summary until both people agree. The content is deleted from Align the moment the recipient&apos;s computer takes it, and after 72 hours at the latest.</p>
      {notice && <p role="status">{notice}</p>}
      {error && <div className="space-y-2 rounded border p-4">
        <p role="alert">{error.message}</p>
        <div className="flex flex-wrap gap-2">
          {error.signIn && <a className={button} href={`/app/sign-in?${signIn}`}>{error.signIn === "again" ? "Sign in again" : "Sign in"}</a>}
          <button className={button} onClick={reload}>Reload</button>
        </div>
      </div>}
      {!data && !error && <p role="status">Loading…</p>}
      {data && <>
        <section className="space-y-3" aria-busy={busy}>
          <h2 className="text-xl font-medium">Your settings here</h2>
          <p>{data.account.opted_in ? "Requests are on for you in this workspace." : "Requests are off for you in this workspace. Nobody can send you one."} {data.account.held ? "They are paused: nothing is sent or delivered until you resume." : ""}</p>
          <div className="flex flex-wrap gap-2">
            <button className={button} disabled={busy} onClick={() => void write("account", "POST", { opted_in: !data.account.opted_in }, data.account.opted_in ? "Requests turned off. Anything waiting was stopped." : "Requests turned on.")}>
              {data.account.opted_in ? "Turn requests off" : "Turn requests on"}
            </button>
            {data.account.opted_in && <button className={button} disabled={busy} onClick={() => void write("account", "POST", { held: !data.account.held }, data.account.held ? "Resumed. Requests a pause held stay held until you release each one." : "Paused.")}>
              {data.account.held ? "Resume" : "Pause"}
            </button>}
          </div>
          <p className="text-sm">{data.computers.length === 0 ? "None of your computers has an approval key registered, so rules and acceptances are made on this page." : `Approval keys: ${data.computers.map((c) => c.name).join(", ")}.`}</p>
        </section>
        <section className="space-y-3" aria-busy={busy}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xl font-medium">Waiting</h2>
            <button className={button} disabled={busy} onClick={reload}>Reload</button>
          </div>
          {data.requests.length === 0 && <p>Nothing is waiting.</p>}
          {data.requests.map((row) => (
            <article key={row.id} className="space-y-3 rounded border p-4">
              <h3 className="font-medium">{kind[row.action]} · {row.held ? "Held by a pause" : stateWords[row.state]}</h3>
              <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
                <dt>{row.role === "sender" ? "To" : "From"}</dt><dd className="break-all">{row.person.label}</dd>
                <dt>Summary</dt><dd className="break-words">{row.summary || "(none)"}</dd>
                <dt>Size</dt><dd>{row.bytes} bytes</dd>
                <dt>SHA-256</dt><dd className="break-all"><code>{row.digest}</code></dd>
                <dt>Expires</dt><dd>{new Date(row.expires_at).toLocaleString()}</dd>
              </dl>
              <div className="flex flex-wrap gap-2">
                {row.role === "recipient" && row.state === "pending_consent" && !row.held && <button className={button} disabled={busy} onClick={() => void write(`requests/${row.id}`, "POST", { decision: "accept" }, "Accepted. The sender's computer sends it next.")}>Accept once</button>}
                {row.role === "recipient" && <button className={button} disabled={busy} onClick={() => void write(`requests/${row.id}`, "POST", { decision: "deny" }, "Denied.")}>Deny</button>}
                {row.role === "sender" && <button className={button} disabled={busy} onClick={() => void write(`requests/${row.id}`, "POST", { decision: "withdraw" }, "Withdrawn.")}>Withdraw</button>}
                {row.held && row.held_by_you && <button className={button} disabled={busy} onClick={() => void write(`requests/${row.id}`, "POST", { decision: "release" }, "Released.")}>Release</button>}
              </div>
            </article>
          ))}
        </section>
        <section className="space-y-3" aria-busy={busy}>
          <h2 className="text-xl font-medium">Standing rules</h2>
          {data.rules.length === 0 && <p>You have no standing rules here. Without one, each request waits for your answer.</p>}
          {data.rules.map((rule) => (
            <div key={rule.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-3">
              <p className="min-w-0 break-words">
                {rule.direction === "send" ? `You may send requests to ${name(rule.person_id)}.` : `${name(rule.person_id)} may send you requests.`}
                {rule.draft_branch ? " A request for changes may create a draft branch." : ""} {rule.source === "device" ? "Approved on your computer." : "Made on this page."}
              </p>
              <button className={button} disabled={busy} onClick={() => void write("rules", "DELETE", { id: rule.id }, "Rule removed. Requests that depended on it were stopped.")}>Remove</button>
            </div>
          ))}
          {data.people.length > 0 && <form className="flex flex-wrap items-end gap-3 rounded border p-3" onSubmit={addRule}>
            <label className="flex flex-col text-sm">Person
              <select name="person" className="rounded border p-2" required>{data.people.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select>
            </label>
            <label className="flex flex-col text-sm">Direction
              <select name="direction" className="rounded border p-2"><option value="receive">They may send to me</option><option value="send">I may send to them</option></select>
            </label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="draft" /> Their change requests may create a draft branch</label>
            <button className={button} disabled={busy}>Add rule</button>
          </form>}
        </section>
      </>}
    </main>
  );
}

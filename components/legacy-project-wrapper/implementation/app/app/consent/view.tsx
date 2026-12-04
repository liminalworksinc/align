"use client";
import { useEffect, useState, type FormEvent } from "react";

type RequestRow = { id:string; sender:string; recipient:string; kind:string; bytes:number; digest:string; author_allowed:boolean; recipient_accepted:boolean };
type Rule = {id:string; sender_id:string; kind:string; max_payload_bytes:number; expires_at:number};
type Inbox = { requests:RequestRow[]; rules:Rule[]; viewer:string };

export default function ConsentInbox({workspace}:{workspace:string}) {
  const [data,setData]=useState<Inbox>();
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    const signal=new AbortController();
    void fetch(`/api/v2/v3/consent?workspace_id=${encodeURIComponent(workspace)}`,{cache:"no-store",signal:signal.signal})
      .then(async r=>{ if(!r.ok) throw new Error(); setData(await r.json() as Inbox); })
      .catch(()=>{ if(!signal.signal.aborted)setError("The inbox couldn’t load. Check that you’re signed in to this workspace."); });
    return ()=>signal.abort();
  },[refresh,workspace]);
  async function write(path:string,method:string,body:Record<string,unknown>) {
    setBusy(true);setError("");
    try {
      const r=await fetch(`/api/v2/v3/${path}`,{method,headers:{"content-type":"application/json"},body:JSON.stringify({workspace_id:workspace,...body}),signal:AbortSignal.timeout(10_000)});
      if(!r.ok){const b=await r.json().catch(()=>({}));setError(b.error==="reauth_required"?"Sign in again before changing consent.":"The change was refused. Reload to check current state.");}
      else setRefresh(x=>x+1);
    } catch {setError("Align didn’t answer. Reload to check current state.");}
    finally {setBusy(false);}
  }
  function addRule(e:FormEvent<HTMLFormElement>){
    e.preventDefault();const f=new FormData(e.currentTarget);
    void write("standing-rules","POST",{sender_id:f.get("sender"),kind:f.get("kind"),max_payload_bytes:Number(f.get("bytes"))});
  }
  const button="rounded border border-zinc-400 px-3 py-2 disabled:opacity-50";
  return <main className="mx-auto max-w-3xl space-y-5 px-5 py-8 text-zinc-900">
    <h1 className="text-3xl font-semibold">Consent inbox</h1>
    <p>Local rehearsal. This inbox uses fixed test messages. Accept permits receipt. The author must separately authorize sending and redeem the one-time grant from a paired device. Nothing here starts a turn.</p>
    {error&&<p role="alert">{error}</p>}
    <section className="space-y-3" aria-label="Pending requests">
      <h2 className="text-xl font-medium">Pending requests</h2>
      {data?.requests.length===0&&<p>No pending requests.</p>}
      {data?.requests.map(r=><article key={r.id} className="space-y-2 rounded border p-4">
        <p><strong>{r.kind}</strong> · {r.bytes} bytes</p>
        <p className="break-all">Sender: {r.sender}</p>
        <p className="break-all text-sm">Digest: <code>{r.digest}</code></p>
        <div className="flex flex-wrap gap-2">
          {r.sender===data.viewer&&!r.author_allowed&&<button className={button} disabled={busy} onClick={()=>void write(`consent/${r.id}`,"POST",{decision:"allow_author",digest:r.digest})}>Authorize sending</button>}
          {r.recipient===data.viewer&&r.sender!==data.viewer&&!r.recipient_accepted&&<button className={button} disabled={busy} onClick={()=>void write(`consent/${r.id}`,"POST",{decision:"accept",digest:r.digest})}>Accept</button>}
          {r.recipient===data.viewer&&<button className={button} disabled={busy} onClick={()=>void write(`consent/${r.id}`,"POST",{decision:"deny",digest:r.digest})}>Deny</button>}
        </div>
      </article>)}
    </section>
    {data&&<section className="space-y-3" aria-label="Standing rules">
      <h2 className="text-xl font-medium">Standing rules</h2>
      <p>Rules last 24 hours and cover receipt only. They do not authorize anyone else’s content.</p>
      {data.rules.map(r=><article key={r.id} className="space-y-2 rounded border p-4"><p className="break-all">{r.sender_id} · {r.kind} · up to {r.max_payload_bytes} bytes</p>
        <button className={button} disabled={busy} onClick={()=>void write("standing-rules","DELETE",{id:r.id})}>Revoke</button></article>)}
      <form onSubmit={addRule} className="grid gap-2 rounded border p-4">
        <label>Sender ID <input name="sender" required maxLength={96} className="rounded border px-2"/></label>
        <label>Request kind <select name="kind" className="rounded border px-2"><option value="message">Message</option><option value="plan">Plan</option></select></label>
        <label>Maximum bytes <input name="bytes" type="number" min={1} max={4096} defaultValue={64} required className="rounded border px-2"/></label>
        <button className={button} disabled={busy}>Create standing rule</button>
      </form>
    </section>}
  </main>;
}

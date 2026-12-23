"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { Panel, StatusPill, ThemeSettingCompact, type StatusKind } from "../../_ui/ds";
import { api, ApiError, Btn, Err, go, Loading, Note, Shell, signInAgain, useAction, useApi } from "../../_ui/kit";
import { PAGE_H1 } from "../../_ui/page-title";
import type { Me } from "../../_ui/server";
import type { TakingComputer } from "@/lib/v2/relay/shared";
import { alignOn, Cmd, ConnectComputer, draftsOn, LATER } from "../../relay/connect-computer";

type ActionKind = "review" | "change" | "message";
type InviteState = "pending" | "accepted" | "expired" | "revoked";

interface Preview {
  id: string;
  workspace_name: string;
  sender_name: string;
  action: ActionKind;
  summary: string;
  payload_bytes: number;
  payload_digest_prefix: string;
  expires_at: number;
  created_at: number;
  state: InviteState;
  email_matches?: boolean;
  member?: boolean;
}

interface AcceptResult {
  decision: "accept";
  workspace_id: string;
  handoff_id: string;
  grant_id: string;
  state: "accepted";
  action: ActionKind;
  draft_branch: boolean;
  payload_digest: string;
  payload_bytes: number;
  expires_at: number;
  joined: boolean;
  computer: TakingComputer;
  sender_email: string | null;
}

const ACTION_LABEL: Record<ActionKind, string> = {
  review: "a code review request",
  change: "an edit request",
  message: "a message",
};

const ACTION_NOUN: Record<ActionKind, string> = {
  review: "code reviews",
  change: "edit requests",
  message: "messages",
};

const STATE_BADGE: Record<InviteState, { kind: StatusKind; label: string }> = {
  pending: { kind: "pending", label: "Waiting for your answer" },
  accepted: { kind: "approved", label: "Already accepted" },
  expired: { kind: "declined", label: "Expired" },
  revoked: { kind: "declined", label: "Unavailable" },
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function formatExpiry(ms: number): string {
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

function PublicFrame({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-(--bg-page) text-(--text-1)">
      <header className="border-b border-(--line) bg-(--bg-panel)">
        <div className="mx-auto flex max-w-2xl items-center justify-between gap-3 px-4 py-3">
          <Link href="/" className="font-display text-[20px] font-semibold tracking-tight text-(--text-1)">
            Align
          </Link>
          <ThemeSettingCompact />
        </div>
      </header>
      <main className="mx-auto max-w-2xl px-4 py-8 max-sm:py-6">{children}</main>
    </div>
  );
}

export default function HandoffInviteView({ me, token, recent }: { me: Me | null; token: string; recent: boolean }) {
  const apiPath = `/api/v2/v3/relay/handoff-invites/${encodeURIComponent(token)}`;
  const preview = useApi<Preview>(apiPath);
  const act = useAction();

  const [draftBranch, setDraftBranch] = useState(true);
  const [alwaysAllow, setAlwaysAllow] = useState(false);
  const [accepted, setAccepted] = useState<AcceptResult | null>(null);
  const [declined, setDeclined] = useState(false);
  const [leaving, setLeaving] = useState(false);

  const gone = preview.status === 404 || preview.status === 410;
  const badge = accepted ? { kind: "approved" as const, label: "Accepted" }
    : declined ? { kind: "declined" as const, label: "Declined" }
    : preview.data && !gone ? STATE_BADGE[preview.data.state] : null;
  const here = `/app/h/${encodeURIComponent(token)}`;
  const signInHref = `/app/sign-in?${new URLSearchParams({ next: here })}`;
  const fresh = recent && !act.reauth;

  const reauth = () => {
    if (!me) return;
    setLeaving(true);
    void signInAgain(here, me.email);
  };

  const answer = (send: () => Promise<void>) =>
    void act.run(async () => {
      try {
        await send();
      } catch (e) {
        // The link may have ended in the meantime, for example because the sender took it back. The page then says so.
        if (!(e instanceof ApiError) || (e.status !== 404 && e.status !== 409)) throw e;
        preview.reload();
        if (e.status === 409) throw e;
      }
    });

  const accept = () =>
    answer(async () => {
      const data = preview.data;
      if (!data) return;
      const body: Record<string, unknown> = {
        decision: "accept",
        always_allow: alwaysAllow,
      };
      if (data.action === "change") {
        body.draft_branch = draftBranch;
      }
      setAccepted(await api<AcceptResult>(apiPath, { body }));
    });

  const decline = () =>
    answer(async () => {
      await api<{ decision: "decline"; state: "declined" }>(apiPath, { body: { decision: "decline" } });
      setDeclined(true);
    });

  const switchAccount = () =>
    void act.run(async () => {
      await fetch("/api/v2/auth/sign-out", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }).catch(() => undefined);
      go(signInHref);
    });

  const body = (
    <div className="min-w-0">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
        <h1 className={PAGE_H1}>Teammate handoff</h1>
        {badge && <StatusPill kind={badge.kind} label={badge.label} />}
      </div>

      <Panel className="mb-4">
        {preview.loading && <Loading />}

        {preview.error &&
          (gone ? (
            <Err>This handoff link is not valid. It may have expired, been declined, or been withdrawn.</Err>
          ) : (
            <div className="space-y-3">
              <Err>
                {preview.status === 503
                  ? "Teammate handoffs are temporarily unavailable on this server. Try again in a moment."
                  : preview.status === null
                    ? "Align couldn't be reached to load this handoff. Check your connection and try again."
                    : preview.error}
              </Err>
              <Btn kind="secondary" disabled={preview.loading} onClick={preview.reload}>
                Retry
              </Btn>
            </div>
          ))}

        {declined && preview.data && (
          <Note>
            You declined. Nothing was sent to you{preview.data.member ? "" : ", and you did not join the workspace"}. {preview.data.sender_name}&apos;s computer is told that you declined.
          </Note>
        )}

        {accepted && preview.data && (
          <div className="space-y-4">
            <p className="text-[15px] text-(--text-2)">
              {accepted.joined ? "You joined " : "You accepted this in "}
              <strong className="text-(--text-1)">{preview.data.workspace_name}</strong>. Requests from teammates are on for you there. {preview.data.sender_name}&apos;s computer sends the text next ({formatBytes(accepted.payload_bytes)}). The Align server keeps it until your computer collects it, or until {formatExpiry(accepted.expires_at)}, and then deletes it.
            </p>
            <ConnectComputer state={accepted.computer} />
            <p className="text-[14px] text-(--text-2)">
              Your computer collects it while Align is on and <Cmd>{`${alignOn(accepted.computer)} supervise up`}</Cmd> is running there. Then{" "}
              <Cmd>{`${alignOn(accepted.computer)} inbox`}</Cmd> lists it, and the same command with its id prints the text{LATER}.
              {accepted.draft_branch && (
                <>
                  {" "}To have it drafted on a new branch, approve that on your computer too: run{" "}
                  <Cmd>{draftsOn(accepted.sender_email ?? preview.data.sender_name, accepted.computer)}</Cmd> there{LATER}. Your working files are not touched.
                </>
              )}
            </p>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Link
                href={`/app/inbox?workspace_id=${encodeURIComponent(accepted.workspace_id)}`}
                className="inline-flex min-h-[38px] max-sm:min-h-[44px] items-center justify-center rounded-(--radius-s) border border-(--accent) bg-(--accent) px-4 py-1.5 text-[14px] font-medium text-(--text-on-accent) hover:border-(--accent-hover) hover:bg-(--accent-hover)"
              >
                Open teammate requests
              </Link>
              <Link
                href={`/app/w/${encodeURIComponent(accepted.workspace_id)}`}
                className="inline-flex min-h-[38px] max-sm:min-h-[44px] items-center justify-center rounded-(--radius-s) border border-(--edge) bg-(--bg-raised) px-4 py-1.5 text-[14px] font-medium text-(--text-1) hover:bg-(--bg-overlay)"
              >
                Open workspace
              </Link>
            </div>
          </div>
        )}

        {preview.data && !gone && !accepted && !declined && (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <p className="text-[16px] text-(--text-2)">
                <strong className="text-(--text-1)">{preview.data.sender_name}</strong> sent you{" "}
                <strong className="text-(--text-1)">{ACTION_LABEL[preview.data.action]}</strong> in{" "}
                <strong className="text-(--text-1)">{preview.data.workspace_name}</strong>.
              </p>
              <div className="rounded-(--radius-s) border border-(--line) bg-(--bg-inset) px-3.5 py-3">
                <p className="mb-1 font-mono text-[11px] uppercase tracking-[0.08em] text-(--text-3)">Summary</p>
                <p className="text-[15px] text-(--text-1) [overflow-wrap:anywhere]">
                  {preview.data.summary.trim() ? preview.data.summary : "No summary provided."}
                </p>
              </div>
            </div>

            <dl className="grid grid-cols-1 gap-2 rounded-(--radius-s) border border-(--line) bg-(--bg-raised) p-3 text-[13px] sm:grid-cols-3">
              <div className="min-w-0">
                <dt className="font-mono text-[11px] uppercase tracking-[0.08em] text-(--text-3)">Size</dt>
                <dd className="mt-0.5 font-medium text-(--text-1)">{formatBytes(preview.data.payload_bytes)}</dd>
              </div>
              <div className="min-w-0">
                <dt className="font-mono text-[11px] uppercase tracking-[0.08em] text-(--text-3)">Content hash (SHA-256)</dt>
                <dd className="mt-0.5 truncate font-mono text-(--text-1)">{preview.data.payload_digest_prefix}…</dd>
              </div>
              <div className="min-w-0">
                <dt className="font-mono text-[11px] uppercase tracking-[0.08em] text-(--text-3)">Expires</dt>
                <dd className="mt-0.5 text-(--text-1)">{formatExpiry(preview.data.expires_at)}</dd>
              </div>
            </dl>

            {preview.data.state === "pending" && (
              <p className="text-[13px] text-(--text-3)">
                What this page shows is on the Align server, and anyone who has the link can read it. The full text, with any files, is still on {preview.data.sender_name}&apos;s computer. If you accept, the server keeps it until your computer collects it, 72 hours at most.
              </p>
            )}

            {preview.data.state !== "pending" ? (
              <Note>
                {preview.data.state === "accepted"
                  ? "This handoff invite has already been accepted. Open Teammate requests to check its status."
                  : preview.data.state === "expired"
                    ? "This handoff invite has expired. Ask your teammate to send a fresh link."
                    : "This handoff invite is no longer available."}
              </Note>
            ) : !me ? (
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <Link
                  href={signInHref}
                  className="inline-flex min-h-[40px] max-sm:min-h-[44px] items-center justify-center rounded-(--radius-s) border border-(--accent) bg-(--accent) px-4 py-2 text-[14px] font-medium text-(--text-on-accent) hover:border-(--accent-hover) hover:bg-(--accent-hover)"
                >
                  Sign in to review and accept
                </Link>
              </div>
            ) : preview.data.email_matches === false ? (
              <div className="space-y-3">
                <Note>
                  This handoff invite was addressed to a different email address. You are currently signed in as {me.email}.
                </Note>
                <Btn disabled={act.busy} onClick={switchAccount}>
                  Sign out and switch account
                </Btn>
              </div>
            ) : (
              <div className="space-y-3 border-t border-(--line) pt-4">
                {!fresh && (
                  <Note>
                    {act.reauth ? `${act.reauth} Nothing has been accepted yet.` : "Accepting a teammate handoff requires a sign-in from the last 15 minutes."}{" "}
                    <button
                      type="button"
                      className="font-medium underline underline-offset-2 disabled:opacity-50"
                      disabled={leaving}
                      onClick={reauth}
                    >
                      Sign in again
                    </button>{" "}
                    to continue.
                  </Note>
                )}

                {preview.data.action === "change" && (
                  <label className="flex min-h-[44px] cursor-pointer items-start gap-2.5 text-[14px] text-(--text-1)">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={draftBranch}
                      disabled={act.busy}
                      onChange={(e) => setDraftBranch(e.target.checked)}
                    />
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      Let my computer draft this edit on a new branch (<code className="font-mono text-[13px]">align/*</code>), without touching my working files. I approve that on my computer too.
                    </span>
                  </label>
                )}

                <label className="flex min-h-[44px] cursor-pointer items-start gap-2.5 text-[14px] text-(--text-2)">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={alwaysAllow}
                    disabled={act.busy}
                    onChange={(e) => setAlwaysAllow(e.target.checked)}
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    Always allow future {ACTION_NOUN[preview.data.action]} from {preview.data.sender_name} in {preview.data.workspace_name}
                  </span>
                </label>

                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <Btn disabled={act.busy || leaving || !fresh} onClick={accept}>
                    {preview.data.member ? (alwaysAllow ? "Accept and always allow" : "Accept") : alwaysAllow ? "Join and always allow" : "Accept and join workspace"}
                  </Btn>
                  <button
                    type="button"
                    disabled={act.busy || leaving}
                    onClick={decline}
                    className="inline-flex min-h-[38px] max-sm:min-h-[44px] items-center justify-center rounded-(--radius-s) border border-(--st-declined) bg-transparent px-4 py-1.5 text-[14px] font-medium text-(--st-declined) hover:bg-(--st-declined-soft) disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Decline
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        <Err>{act.error}</Err>
      </Panel>
    </div>
  );

  if (me) {
    return <Shell me={me}>{body}</Shell>;
  }
  return <PublicFrame>{body}</PublicFrame>;
}

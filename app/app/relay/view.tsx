"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Panel, StatusPill, ThemeSettingCompact } from "../_ui/ds";
import { Shell, type WsSummary } from "../_ui/kit";
import { PAGE_H1 } from "../_ui/page-title";
import type { Me } from "../_ui/server";
import type { TakingComputer } from "@/lib/v2/relay/shared";
import { alignOn, Cmd, ConnectComputer, draftsOn, LATER } from "./connect-computer";

type Action = "message" | "review" | "change";
type ApprovalAssurance = "touch-id" | "passkey" | "software-key";
type ApprovalKeyAlg = "ecdsa-p256" | "ed25519";
type Row = {
  id: string;
  role: "sender" | "recipient";
  state: "pending_consent" | "accepted" | "deliverable";
  held: boolean;
  held_by_you: boolean;
  held_by_other: boolean;
  person: { id: string; label: string };
  action: Action;
  summary: string;
  digest: string;
  bytes: number;
  expires_at: number;
};
/** A link this person made with `align ask` that nobody has answered yet. */
type OpenLink = { id: string; email: string; action: Action; summary: string; expires_at: number };
type Rule = {
  id: string;
  person_id: string;
  direction: "send" | "receive";
  actions: Action[];
  draft_branch: boolean;
  source: "browser" | "device";
  approval_assurance?: ApprovalAssurance | string | null;
};
type Computer = {
  name: string;
  key_id: string;
  assurance?: ApprovalAssurance | string | null;
  key_alg?: ApprovalKeyAlg;
};
type Inbox = {
  workspace: { id: string; name: string };
  account: { opted_in: boolean; held: boolean };
  requests: Row[];
  links: OpenLink[];
  rules: Rule[];
  people: { id: string; label: string }[];
  computer: TakingComputer;
  computers: Computer[];
};
type Failure = { message: string; signIn?: "required" | "again" };

const ASSURANCE_BADGE: Record<ApprovalAssurance, { kind: "approved" | "launched" | "pending"; label: string }> = {
  "touch-id": { kind: "approved", label: "Touch ID (Secure Enclave)" },
  passkey: { kind: "launched", label: "Passkey (WebAuthn UV)" },
  "software-key": { kind: "pending", label: "Software key (Ed25519 TTY)" },
};
const UNKNOWN_ASSURANCE_BADGE = { kind: "draft" as const, label: "Unverified assurance" };

function assuranceBadge(assurance: ApprovalAssurance | string | null | undefined) {
  if (assurance === "touch-id" || assurance === "passkey" || assurance === "software-key") {
    return ASSURANCE_BADGE[assurance];
  }
  return UNKNOWN_ASSURANCE_BADGE;
}

function ruleSourceLabel(rule: Rule): string {
  if (rule.source !== "device") return "Added on this page";
  return `Approved with ${assuranceBadge(rule.approval_assurance).label}`;
}

const LIVE_POLL_MS = 10_000;

const BTN_BASE =
  "inline-flex min-h-[36px] max-sm:min-h-[44px] items-center justify-center rounded-(--radius-s) border px-3.5 py-1.5 text-[14px] font-medium transition-[color,background-color,border-color,opacity] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus) disabled:cursor-not-allowed disabled:opacity-50";
const BTN_PRIMARY = `${BTN_BASE} border-(--accent) bg-(--accent) text-(--text-on-accent) hover:border-(--accent-hover) hover:bg-(--accent-hover)`;
const BTN_SECONDARY = `${BTN_BASE} border-(--edge) bg-(--bg-raised) text-(--text-1) hover:bg-(--bg-overlay)`;
const BTN_DANGER = `${BTN_BASE} border-(--st-declined) bg-transparent text-(--st-declined) hover:bg-(--st-declined-soft)`;
const FIELD_CLASS =
  "min-h-[36px] max-sm:min-h-[44px] rounded-(--radius-s) border border-(--edge) bg-(--bg-inset) px-3 py-1.5 text-[14px] text-(--text-1) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus)";

const ACTIONS: Action[] = ["change", "message", "review"];
const KIND_LABEL: Record<Action, string> = {
  message: "Message",
  review: "Code review",
  change: "Edit request",
};
const ACTION_PLURAL: Record<Action, string> = {
  message: "messages",
  review: "code reviews",
  change: "edit requests",
};
const STATE_WORDS: Record<Row["state"], string> = {
  pending_consent: "Waiting for answer",
  accepted: "Allowed, waiting for sender's computer",
  deliverable: "Ready for recipient's computer",
};

/** What a recipient's release of a waiting request did, from the request as the server returned it. */
function released(answer: unknown): string {
  const after = answer as { state?: string; held?: boolean } | null;
  if (after?.state === "accepted") return "Released and allowed once. Your teammate's computer sends it next.";
  if (after?.held) return "Released. The other person's pause still holds it, and it will wait for your answer again after that.";
  return "Released. It is waiting for your answer.";
}

function failure(status: number, code: unknown, writing: boolean): Failure {
  if (status === 401) return { message: "Sign in to see your teammate requests.", signIn: "required" };
  if (status === 403 && code === "reauth_required") return { message: "Sign in again first. Your change was not saved.", signIn: "again" };
  if (status === 403 && (code === "read_only" || code === "viewer_read_only")) {
    return { message: "Viewers have read-only access and cannot use teammate requests. Ask a workspace owner to change your role to Member." };
  }
  if (status === 503) return { message: "Requests between people are not available on this server yet." };
  if (writing) return { message: "Align couldn't apply that. The list below shows the current state." };
  if (status === 404) return { message: "This inbox is not available. Check that you are a member of this workspace." };
  return { message: "The inbox couldn't load." };
}

function rowStatus(row: Row): { kind: "held" | "pending" | "approved" | "launched"; label: string } {
  if (row.held) return { kind: "held", label: "Paused" };
  if (row.state === "pending_consent") return { kind: "pending", label: STATE_WORDS.pending_consent };
  if (row.state === "accepted") return { kind: "approved", label: STATE_WORDS.accepted };
  return { kind: "launched", label: STATE_WORDS.deliverable };
}

export default function RelayInbox({
  workspace: initialWorkspace,
  me = null,
  basePath = "/app/inbox",
}: {
  workspace?: string;
  me?: Me | null;
  basePath?: "/app/inbox" | "/app/relay";
}) {
  const [selectedWs, setSelectedWs] = useState<string | undefined>(initialWorkspace);
  const [workspaces, setWorkspaces] = useState<WsSummary[] | null>(null);
  const [wsLoaded, setWsLoaded] = useState(Boolean(initialWorkspace) && !me);
  const [data, setData] = useState<Inbox>();
  const [error, setError] = useState<Failure>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [ruleDirection, setRuleDirection] = useState<"receive" | "send">("receive");
  const [ruleDraft, setRuleDraft] = useState(false);
  const [formFocused, setFormFocused] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  const lock = useRef(false);

  useEffect(() => {
    if (initialWorkspace && !me) return;
    const abort = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/api/v2/workspaces", { cache: "no-store", signal: abort.signal });
        const body = (await res.json().catch(() => null)) as { workspaces?: WsSummary[]; error?: string } | null;
        if (abort.signal.aborted) return;
        if (res.ok && Array.isArray(body?.workspaces)) {
          setWorkspaces(body.workspaces);
          if (!initialWorkspace && body.workspaces.length > 0) setSelectedWs(body.workspaces[0]!.id);
        } else if (!initialWorkspace) {
          setError(failure(res.status, body?.error, false));
        }
      } catch {
        if (!abort.signal.aborted && !initialWorkspace) setError({ message: "Align didn't answer." });
      } finally {
        if (!abort.signal.aborted) setWsLoaded(true);
      }
    })();
    return () => abort.abort();
  }, [initialWorkspace, me]);

  const workspace = initialWorkspace ?? selectedWs;
  const activeWsSummary = workspaces?.find((w) => w.id === workspace) ?? null;
  const isViewer = activeWsSummary?.role === "viewer";

  useEffect(() => {
    if (!workspace || !wsLoaded || isViewer) return;
    const abort = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`/api/v2/v3/relay/requests?${new URLSearchParams({ workspace_id: workspace })}`, {
          cache: "no-store",
          signal: abort.signal,
        });
        const body = await response.json().catch(() => null);
        if (abort.signal.aborted) return;
        if (response.ok) {
          setData(body as Inbox);
          setError(undefined);
        } else {
          setError(failure(response.status, body?.error, false));
        }
      } catch {
        if (!abort.signal.aborted) setError({ message: "Align didn't answer." });
      }
    })();
    return () => abort.abort();
  }, [workspace, wsLoaded, isViewer, refresh]);

  const pauseLive = busy || formFocused || formDirty || !workspace || !wsLoaded || isViewer || Boolean(error?.signIn);

  useEffect(() => {
    if (pauseLive) return;
    const triggerRefresh = () => {
      if (document.visibilityState === "visible") {
        setRefresh((n) => n + 1);
      }
    };
    const timer = window.setInterval(triggerRefresh, LIVE_POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setRefresh((n) => n + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [pauseLive]);

  const reload = () => {
    setError(undefined);
    setRefresh((n) => n + 1);
  };

  /** `done` is the notice on success, or a function of the answer when what happened depends on it. */
  async function write(path: string, method: "POST" | "DELETE", body: Record<string, unknown>, done: string | ((answer: unknown) => string)) {
    if (!workspace || lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    // A new action replaces the last one's outcome, refused or not.
    setError(undefined);
    try {
      const response = await fetch(`/api/v2/v3/relay/${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspace_id: workspace, ...body }),
      });
      if (response.ok) setNotice(typeof done === "string" ? done : done(await response.json().catch(() => null)));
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
    const direction = ruleDirection;
    setFormDirty(false);
    void write(
      "rules",
      "POST",
      {
        person_id: String(form.get("person") ?? ""),
        direction,
        actions: ACTIONS,
        draft_branch: direction === "receive" && ruleDraft,
      },
      "Always-allowed rule saved.",
    );
  }

  const nextUrl = workspace ? `${basePath}?${new URLSearchParams({ workspace_id: workspace })}` : basePath;
  const signIn = new URLSearchParams({ next: nextUrl });
  if (error?.signIn === "again") signIn.set("reauth", "1");
  const name = (id: string) => data?.people.find((p) => p.id === id)?.label ?? id;

  const content = (
    <div className="mx-auto max-w-4xl space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          {data && (
            <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-(--text-3)">
              {data.workspace.name}
            </p>
          )}
          <h1 className={PAGE_H1}>Teammate requests</h1>
          <p className="max-w-prose text-[15px] text-(--text-2)">
            Messages, code reviews, and edit requests with teammates.
          </p>
        </div>
        {!initialWorkspace && workspaces && workspaces.length > 1 && (
          <label className="flex flex-col gap-1 text-[13px] text-(--text-2)">
            <span>Workspace</span>
            <select
              className={FIELD_CLASS}
              value={workspace ?? ""}
              onChange={(e) => {
                setData(undefined);
                setError(undefined);
                setNotice("");
                setFormDirty(false);
                setRuleDirection("receive");
                setRuleDraft(false);
                setSelectedWs(workspaces.find((w) => w.id === e.target.value)?.id);
              }}
            >
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </header>

      <p className="rounded-(--radius-m) border border-(--line) bg-(--bg-inset) px-4 py-3 text-[14px] text-(--text-2)">
        A request&apos;s text stays on the sender&apos;s computer until both people agree. Then the Align server keeps it until the other computer collects it, 72 hours at most, and deletes it. Before that the server has only who, what kind, the size, a hash of the text and a short summary. Anyone who has a link can read its summary.
      </p>

      {notice && (
        <p role="status" className="rounded-(--radius-s) border border-(--st-approved)/40 bg-(--st-approved-soft) px-3.5 py-2.5 text-[14px] font-medium text-(--text-1)">
          {notice}
        </p>
      )}

      {error && !isViewer && (
        <div className="space-y-3 rounded-(--radius-m) border border-(--st-declined)/40 bg-(--st-declined-soft) p-4">
          <p role="alert" className="text-[14px] font-medium text-(--text-1)">
            {error.message}
          </p>
          <div className="flex flex-wrap gap-2">
            {error.signIn && (
              <a className={BTN_PRIMARY} href={`/app/sign-in?${signIn}`}>
                {error.signIn === "again" ? "Sign in again" : "Sign in"}
              </a>
            )}
            <button type="button" className={BTN_SECONDARY} onClick={reload}>
              Reload
            </button>
          </div>
        </div>
      )}

      {isViewer && workspace && (
        <Panel eyebrow="Read-only access" title="Teammate requests are not available for viewers">
          <div className="space-y-3">
            <p className="text-[15px] text-(--text-2)">
              You are a viewer in <strong className="text-(--text-1)">{activeWsSummary.name}</strong>. Viewers have read-only workspace access and cannot send, receive, or approve teammate requests. Ask a workspace owner to change your role to Member if you need access.
            </p>
            <div>
              <Link href={`/app/w/${encodeURIComponent(activeWsSummary.id)}`} className={BTN_SECONDARY}>
                Back to workspace
              </Link>
            </div>
          </div>
        </Panel>
      )}

      {wsLoaded && !workspace && !error && (
        <Panel>
          <p className="text-[15px] text-(--text-2)">
            You are not in a workspace yet.{" "}
            <Link href="/app" className="font-medium text-(--accent-text) underline">
              Open your workspaces
            </Link>{" "}
            to create or join one.
          </p>
        </Panel>
      )}

      {workspace && !isViewer && !data && !error && (
        <p role="status" className="text-[15px] text-(--text-3)">
          Loading…
        </p>
      )}

      {data && !isViewer && (
        <div className="space-y-5" aria-busy={busy}>
          <Panel
            eyebrow="Settings"
            title="Your inbox status"
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <StatusPill
                  kind={data.account.held ? "held" : data.account.opted_in ? "approved" : "draft"}
                  label={data.account.held ? "Paused" : data.account.opted_in ? "On" : "Off"}
                  size="s"
                />
              </div>
            }
          >
            <div className="space-y-3">
              <p className="text-[14px] text-(--text-2)">
                {data.account.opted_in
                  ? "Teammate requests are on for you in this workspace."
                  : "Teammate requests are off for you in this workspace. Nobody can send you one."}
                {data.account.held ? " Delivery is paused: nothing is sent or delivered until you resume and release each item." : ""}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={data.account.opted_in ? BTN_SECONDARY : BTN_PRIMARY}
                  disabled={busy}
                  onClick={() =>
                    void write(
                      "account",
                      "POST",
                      { opted_in: !data.account.opted_in },
                      data.account.opted_in ? "Requests turned off. Anything waiting was stopped." : "Requests turned on.",
                    )
                  }
                >
                  {data.account.opted_in ? "Turn requests off" : "Turn requests on"}
                </button>
                {data.account.opted_in && (
                  <button
                    type="button"
                    className={BTN_SECONDARY}
                    disabled={busy}
                    onClick={() =>
                      void write(
                        "account",
                        "POST",
                        { held: !data.account.held },
                        data.account.held ? "Resumed. Paused requests stay paused until you release each one." : "Paused.",
                      )
                    }
                  >
                    {data.account.held ? "Resume" : "Pause"}
                  </button>
                )}
              </div>
              {data.account.opted_in && <ConnectComputer state={data.computer} />}
              {data.computers.length === 0 ? (
                <p className="text-[13px] text-(--text-3)">
                  No computer has an approval key verified yet, so approvals and rules are managed on this page.
                </p>
              ) : (
                <div className="space-y-1.5">
                  <p className="text-[13px] text-(--text-3)">Verified approval keys:</p>
                  <ul className="flex flex-wrap gap-2">
                    {data.computers.map((c) => {
                      const badge = assuranceBadge(c.assurance);
                      return (
                        <li
                          key={c.key_id}
                          className="inline-flex flex-wrap items-center gap-1.5 rounded-(--radius-s) border border-(--line) bg-(--bg-inset) px-2.5 py-1 text-[13px] text-(--text-1)"
                        >
                          <span className="font-medium">{c.name}</span>
                          <StatusPill kind={badge.kind} label={badge.label} size="s" />
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          </Panel>

          <Panel
            eyebrow="Queue"
            title="Waiting"
            actions={
              <button type="button" className={BTN_SECONDARY} disabled={busy} onClick={reload}>
                Reload
              </button>
            }
          >
            {data.requests.length + data.links.length === 0 ? (
              <p className="text-[14px] text-(--text-2)">Nothing is waiting right now.</p>
            ) : (
              <div className="space-y-3">
                {data.links.map((link) => (
                  <article key={link.id} className="space-y-3 rounded-(--radius-m) border border-(--line) bg-(--bg-raised) p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-[15px] font-semibold text-(--text-1)">{KIND_LABEL[link.action]}, sent as a link</h3>
                      <StatusPill kind="pending" label="Not answered yet" size="s" />
                    </div>
                    <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[14px]">
                      <dt className="text-(--text-3)">For</dt>
                      <dd className="min-w-0 break-all text-(--text-1)">{link.email}</dd>
                      <dt className="text-(--text-3)">Summary</dt>
                      <dd className="min-w-0 break-words text-(--text-1)">{link.summary || "(none)"}</dd>
                      <dt className="text-(--text-3)">Expires</dt>
                      <dd className="text-(--text-2)">{new Date(link.expires_at).toLocaleString()}</dd>
                    </dl>
                    <button
                      type="button"
                      className={BTN_SECONDARY}
                      disabled={busy}
                      onClick={() => void write("handoff-invites", "DELETE", { id: link.id }, "Withdrawn. The link no longer works.")}
                    >
                      Withdraw
                    </button>
                  </article>
                ))}
                {data.requests.map((row) => {
                  const status = rowStatus(row);
                  const canAnswer = row.role === "recipient" && row.state === "pending_consent" && !row.held;
                  const existingReceive = data.rules.find((r) => r.person_id === row.person.id && r.direction === "receive");
                  const mergedActions: Action[] = ACTIONS.filter(
                    (a) => a === row.action || (existingReceive?.actions.includes(a) ?? false),
                  );
                  const actionPlural = ACTION_PLURAL[row.action];
                  return (
                    <article key={row.id} className="space-y-3 rounded-(--radius-m) border border-(--line) bg-(--bg-raised) p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-[15px] font-semibold text-(--text-1)">{KIND_LABEL[row.action]}</h3>
                        <StatusPill kind={status.kind} label={status.label} size="s" />
                      </div>
                      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[14px]">
                        <dt className="text-(--text-3)">{row.role === "sender" ? "To" : "From"}</dt>
                        <dd className="min-w-0 break-all text-(--text-1)">{row.person.label}</dd>
                        <dt className="text-(--text-3)">Summary</dt>
                        <dd className="min-w-0 break-words text-(--text-1)">{row.summary || "(none)"}</dd>
                        <dt className="text-(--text-3)">Expires</dt>
                        <dd className="text-(--text-2)">{new Date(row.expires_at).toLocaleString()}</dd>
                      </dl>
                      <details className="group/details text-[13px] text-(--text-2)">
                        <summary className="inline-flex min-h-[32px] cursor-pointer list-none items-center gap-1.5 font-medium text-(--text-3) underline underline-offset-4 hover:text-(--text-1) [&::-webkit-details-marker]:hidden">
                          <span aria-hidden="true" className="inline-block transition-transform group-open/details:rotate-90">
                            ▸
                          </span>
                          Technical details
                        </summary>
                        <dl className="mt-2 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-(--radius-s) border border-(--line) bg-(--bg-inset) p-2.5 font-mono text-[12px]">
                          <dt className="text-(--text-3)">Size</dt>
                          <dd className="text-(--text-2)">{row.bytes.toLocaleString()} bytes</dd>
                          <dt className="text-(--text-3)">SHA-256</dt>
                          <dd className="break-all text-(--text-2)">
                            <code>{row.digest}</code>
                          </dd>
                        </dl>
                      </details>
                      <div className="flex flex-wrap gap-2 pt-1">
                        {canAnswer && (
                          <button
                            type="button"
                            className={BTN_PRIMARY}
                            disabled={busy}
                            onClick={() =>
                              void write(`requests/${row.id}`, "POST", { decision: "accept" }, "Allowed once. Your teammate's computer sends it next.")
                            }
                          >
                            Allow once
                          </button>
                        )}
                        {canAnswer && (
                          <button
                            type="button"
                            className={BTN_SECONDARY}
                            disabled={busy}
                            onClick={() =>
                              void write(
                                "rules",
                                "POST",
                                {
                                  person_id: row.person.id,
                                  direction: "receive",
                                  actions: mergedActions,
                                  draft_branch: existingReceive?.draft_branch ?? false,
                                },
                                `Always allowed for ${actionPlural} from this teammate.`,
                              )
                            }
                          >
                            Always allow {actionPlural}
                          </button>
                        )}
                        {row.role === "recipient" && (
                          <button
                            type="button"
                            className={BTN_DANGER}
                            disabled={busy}
                            onClick={() => void write(`requests/${row.id}`, "POST", { decision: "deny" }, "Declined.")}
                          >
                            Decline
                          </button>
                        )}
                        {row.role === "sender" && (
                          <button
                            type="button"
                            className={BTN_SECONDARY}
                            disabled={busy}
                            onClick={() => void write(`requests/${row.id}`, "POST", { decision: "withdraw" }, "Withdrawn.")}
                          >
                            Withdraw
                          </button>
                        )}
                        {row.held && row.held_by_you && (
                          row.role === "recipient" && row.state === "pending_consent" && !data.account.held && !row.held_by_other ? (
                            // Releasing a request that still waits for your answer is your answer: it is allowed once.
                            // While you are paused, or the other person's pause also holds it, it only lifts your hold.
                            <button
                              type="button"
                              className={BTN_PRIMARY}
                              disabled={busy}
                              onClick={() => void write(`requests/${row.id}`, "POST", { decision: "release" }, released)}
                            >
                              Release and allow once
                            </button>
                          ) : (
                            <button
                              type="button"
                              className={BTN_PRIMARY}
                              disabled={busy}
                              onClick={() =>
                                void write(
                                  `requests/${row.id}`,
                                  "POST",
                                  { decision: "release" },
                                  row.held_by_other ? "Released. The other person's pause still holds it." : "Released.",
                                )
                              }
                            >
                              Release
                            </button>
                          )
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </Panel>

          <Panel eyebrow="Permissions" title="Always allowed">
            <div className="space-y-4">
              {data.rules.length === 0 ? (
                <p className="text-[14px] text-(--text-2)">
                  No always-allowed teammates yet. Without one, each request waits for your answer.
                </p>
              ) : (
                <ul className="space-y-2.5">
                  {data.rules.map((rule) => (
                    <li
                      key={rule.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-(--radius-s) border border-(--line) bg-(--bg-raised) px-3.5 py-3"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="break-words text-[14px] text-(--text-1)">
                          {rule.direction === "send"
                            ? `You can send requests to ${name(rule.person_id)}.`
                            : `${name(rule.person_id)} can send requests to you.`}
                          {rule.draft_branch ? " Their edit requests can be drafted on a new branch." : ""}
                        </p>
                        {rule.draft_branch && rule.source !== "device" && (
                          <p className="text-[13px] text-(--text-2)">
                            No draft is made until you approve that on your computer too. Run <Cmd>{draftsOn(name(rule.person_id), data.computer)}</Cmd> there{LATER}.
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <p className="text-[12px] text-(--text-3)">{ruleSourceLabel(rule)}</p>
                          {rule.source === "device" && (
                            <StatusPill
                              kind={assuranceBadge(rule.approval_assurance).kind}
                              label={assuranceBadge(rule.approval_assurance).label}
                              size="s"
                            />
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={BTN_DANGER}
                        disabled={busy}
                        onClick={() =>
                          void write("rules", "DELETE", { id: rule.id }, "Removed. Requests that depended on it were stopped.")
                        }
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              {data.people.length > 0 && (
                <form
                  className="space-y-3 rounded-(--radius-m) border border-(--line) bg-(--bg-inset) p-4"
                  onSubmit={addRule}
                  onFocus={() => setFormFocused(true)}
                  onBlur={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setFormFocused(false);
                    }
                  }}
                >
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="flex min-w-0 flex-col gap-1 text-[13px] font-medium text-(--text-2)">
                      Teammate
                      <select name="person" className={FIELD_CLASS} required onChange={() => setFormDirty(true)}>
                        {data.people.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex min-w-0 flex-col gap-1 text-[13px] font-medium text-(--text-2)">
                      Direction
                      <select
                        name="direction"
                        className={FIELD_CLASS}
                        value={ruleDirection}
                        onChange={(e) => {
                          const next = e.target.value === "send" ? "send" : "receive";
                          setRuleDirection(next);
                          if (next === "send") setRuleDraft(false);
                          setFormDirty(true);
                        }}
                      >
                        <option value="receive">They can send to me</option>
                        <option value="send">I can send to them</option>
                      </select>
                    </label>
                  </div>
                  {ruleDirection === "receive" && (
                    <label className="flex min-h-[36px] items-center gap-2.5 text-[14px] text-(--text-2) max-sm:min-h-[44px]">
                      <input
                        type="checkbox"
                        name="draft"
                        checked={ruleDraft}
                        onChange={(e) => {
                          setRuleDraft(e.target.checked);
                          setFormDirty(true);
                        }}
                        className="size-4 shrink-0 accent-(--accent)"
                      />
                      <span>Let my computer draft their edit requests on a new branch, without touching my working files</span>
                    </label>
                  )}
                  {ruleDirection === "receive" && ruleDraft && (
                    <p className="text-[13px] text-(--text-2)">
                      This page alone starts no draft. You also approve it on your computer: run <Cmd>{`${alignOn(data.computer)} drafts <their email> on`}</Cmd> there{LATER}.
                    </p>
                  )}
                  <div>
                    <button type="submit" className={BTN_PRIMARY} disabled={busy}>
                      Always allow
                    </button>
                  </div>
                </form>
              )}
            </div>
          </Panel>
        </div>
      )}
    </div>
  );

  if (me) {
    return (
      <Shell me={me} ws={workspace} tab="Teammate requests">
        {content}
      </Shell>
    );
  }

  return (
    <div className="min-h-screen bg-(--bg-page) text-(--text-1)">
      <header className="border-b border-(--line) bg-(--bg-inset)">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-4 px-5 py-3">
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

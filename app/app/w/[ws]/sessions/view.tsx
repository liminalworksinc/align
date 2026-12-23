"use client";
import { useLiveReload } from "../../../_ui/live";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError, Btn, Err, Loading, Note, num, Pill, Shell, SignInAgain, useAction, useApi, when } from "../../../_ui/kit";
import { Panel } from "../../../_ui/ds";
import type { Me } from "../../../_ui/server";
import { EvidencePill } from "../../../_ui/evidence";
import { HoldBanner } from "../../../_ui/requests";
import { receiptEvidence } from "@/lib/v2/home-core.mts";
import { count } from "@/lib/v2/plural.mts";
import { shareAgainWords } from "@/lib/v2/share-again.mts";
import type { AnySession, GoalLabel, MySession, StopStatus } from "../../../_ui/types";
import { epochOriginLabel } from "@/lib/v2/epoch-origin.mts";
import { formatCodingApp } from "@/lib/v2/coding-app.mts";
import { resolveSessionHonesty, type EnforcementTier, type MeteringFidelity, type SessionHonesty } from "@/lib/paste-lines";

type SessionWithCaps<T> = T & {
  enforcement_tier?: EnforcementTier | string | null;
  metering_fidelity?: MeteringFidelity | string | null;
  bypasses_pre_tool?: readonly string[] | null;
  bypasses_pre_tool_json?: string | null;
};
type MySessionView = SessionWithCaps<MySession>;
type AnySessionView = SessionWithCaps<AnySession>;

function EnforcementBadges({ h }: { h: SessionHonesty }) {
  return (
    <>
      {h.enforcementLabel && h.enforcementTier && (
        <span data-enforcement-tier={h.enforcementTier} className="inline-flex max-w-full">
          <Pill tone={h.enforcementTone}>{h.enforcementLabel}</Pill>
        </span>
      )}
      {h.hostedToolCaveat && (
        <span data-hosted-tool-caveat title={h.hostedToolCaveat} className="inline-flex max-w-full">
          <Pill tone="neutral">Hosted tools outside hook</Pill>
        </span>
      )}
      {h.spendUnmeteredLocally && h.meteringFidelity && h.meteringLabel && (
        <span data-metering-fidelity={h.meteringFidelity} className="inline-flex max-w-full">
          <Pill tone="amber">{h.meteringLabel}</Pill>
        </span>
      )}
    </>
  );
}

const goalText = (g: GoalLabel | null | undefined) => (!g ? "no goal" : g.private ? "a goal you can't see" : g.title);

/** How far a stop or resume got, with its evidence class (the checklist's §E2): a delivery receipt once the machine
 *  sent any receipt, else not observed. */
function StopStatusPills({ s, stopped, ended = false }: { s: StopStatus | null; stopped: boolean; ended?: boolean }) {
  const text = stopText(s, stopped, ended);
  if (!text) return null;
  return (
    <>
      <Pill tone={stopped ? "red" : "neutral"}>{text}</Pill>
      <EvidencePill c={receiptEvidence(s?.receipts.length ?? 0)} />
    </>
  );
}

/** Plain words for how far a stop or resume got: sent, received by the machine, active there. A session whose machine
 *  signed out can't get either, so it never reads "sent". */
function stopText(s: StopStatus | null, stopped: boolean, ended = false) {
  if (ended) return stopped ? "Stopped; can't be resumed from here" : null;
  if (!s) return stopped ? "Stop requested" : null;
  const has = (x: string) => s.receipts.some((r) => r.state === x);
  if (s.kind === "stop") return has("enforced") ? "Local stop active" : has("received") ? "Stop received by the machine" : "Stop sent, not yet received";
  return has("applied") || has("received") ? "Resumed" : "Resume sent, not yet received";
}

/** How to share a session again that ended when its person left the workspace, by where its machine stands now (W7):
 *  the words the Stop and Resume refusal uses too (lib/v2/share-again.mts, E2E-WEB cycle 13 W1), with the machine's
 *  name wrapped anywhere and the Devices page linked. */
function shareAgain(s: MySession): ReactNode {
  return shareAgainWords(s.device, null).map((p, i) =>
    typeof p === "string" ? (
      p
    ) : "device" in p ? (
      <span key={i} className="[overflow-wrap:anywhere]">
        {p.device}
      </span>
    ) : (
      <Link key={i} href="/app/devices" className="text-(--accent-text) underline">
        {p.devices_page}
      </Link>
    ),
  );
}

/** Stop and Resume refusals that mean the session's sharing ended since the page loaded: the list is reloaded and the
 *  refusal is shown at the session's row (E2E-WEB cycle 13 W2). */
const ENDED_CODES = new Set(["member_removed", "device_signed_out", "sharing_stopped"]);

/** A Stop or Resume refused because the session's sharing ended: at its row, as an alert that takes focus, so a
 *  keyboard or screen reader user hears why where they pressed. */
function RowRefusal({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [text]);
  return (
    <p
      ref={ref}
      tabIndex={-1}
      role="alert"
      data-row-refusal
      className="my-2 w-full rounded-(--radius-s) border border-(--st-declined) bg-(--st-declined-soft) px-3 py-2 text-[15px] text-(--text-1) [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus)"
    >
      {text}
    </p>
  );
}

/** The refused row: the session, where its row was in the owner's list (it leaves the list once reloaded, as an ended
 *  session does), and the refusal. */
interface Refused {
  key: string;
  text: string;
  row: AnySessionView | null;
  index: number;
}

/** How many sessions each list shows at first, and how many more each press of Show more adds. */
const PAGE = 200;
interface SessionLists {
  mine: MySessionView[];
  mine_total: number;
  all: AnySessionView[] | null;
  all_total: number | null;
  names_available: boolean;
}

/** Under a list that shows only its newest sessions: how many there are, and more of them. */
function ShowMore({ shown, total, busy, onMore }: { shown: number; total: number; busy: boolean; onMore: () => void }) {
  if (total <= shown) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <p className="text-[14px] text-(--text-2)" data-list-cut>
        Showing the newest {num(shown)} of {count(total, "session", undefined, num)}.
      </p>
      <Btn kind="secondary" disabled={busy} onClick={onMore}>
        Show more
      </Btn>
    </div>
  );
}

export default function Sessions({ me, ws }: { me: Me; ws: string }) {
  const [limit, setLimit] = useState(PAGE);
  const d = useApi<SessionLists>(`/api/v2/workspaces/${ws}/sessions?limit=${limit}`);
  // The lists stay on the page while a longer one is read.
  const [last, setLast] = useState<{ ws: string; lists: SessionLists } | null>(null);
  if (d.data && d.data !== last?.lists) setLast({ ws, lists: d.data });
  const lists = d.data ?? (last?.ws === ws ? last.lists : null);
  const more = () => setLimit((n) => n + PAGE);
  // Live (LIM-2503): read again when this person's view of it moves (a stop, a resume, a decision in another window).
  useLiveReload(ws, ["sessions", "presence"], d.reload);
  const holds = useApi<{ holds: { goal: { id: string; title: string }; held_by: { id: string; name: string }; reason: string | null; held_at: string }[] }>(`/api/v2/workspaces/${ws}/holds`);
  useLiveReload(ws, ["sessions", "goals", "presence"], holds.reload);
  const act = useAction();
  const base = `/api/v2/workspaces/${ws}/sessions`;
  const [alreadyDeleted, setAlreadyDeleted] = useState(false);
  const [refused, setRefused] = useState<Refused | null>(null);
  /** Every action starts afresh: the note about an already deleted history is about that delete only (W5), and a
   *  refusal shown at a row is about that press only. */
  const post = (key: string, verb: string) =>
    act.run(() => {
      setAlreadyDeleted(false);
      setRefused(null);
      return api(`${base}/${key}/${verb}`, { body: {} });
    }, d.reload);
  /** Stop or Resume. Refused because the session's sharing ended since the page loaded (its person left, or its
   *  machine signed out): the page reloads, so no ended row keeps offering them, and the refusal is shown and focused
   *  at that session's row, kept in place in the owner's list though the session has left it (W2). */
  const stopOrResume = (key: string, verb: "stop" | "resume", row: AnySessionView | null = null, index = 0) =>
    act.run(async () => {
      setAlreadyDeleted(false);
      setRefused(null);
      try {
        await api(`${base}/${key}/${verb}`, { body: {} });
      } catch (e) {
        if (!(e instanceof ApiError && ENDED_CODES.has(e.code))) throw e;
        setRefused({ key, text: e.message, row, index });
      }
    }, d.reload);
  /** Names for one session: only its person, here, can turn them on (LIM-2529). */
  const setNames = (key: string, enabled: boolean) =>
    act.run(() => {
      setAlreadyDeleted(false);
      setRefused(null);
      return api(`${base}/${key}/work-signals`, { method: "PUT", body: { enabled } });
    }, d.reload);
  /** The owner's list, with a refused session that has left it kept where it was, shown with its refusal. */
  const everyone = (() => {
    const list = lists?.all ?? null;
    if (!list || !refused?.row || list.some((s) => s.session_key === refused.key)) return list;
    const at = Math.min(refused.index, list.length);
    return [...list.slice(0, at), refused.row, ...list.slice(at)];
  })();
  /** Delete a session's shared history. 410 history_deleted means it is already gone (deleted in another tab or window,
   *  or from the machine): the deletion is done, so the row goes and the page says so instead of an error (Z3). */
  const del = (key: string) =>
    act.run(async () => {
      setAlreadyDeleted(false);
      try {
        await api(`${base}/${key}`, { method: "DELETE" });
      } catch (e) {
        if (!(e instanceof ApiError && e.code === "history_deleted")) throw e;
        setAlreadyDeleted(true);
      }
    }, d.reload);

  return (
    <Shell me={me} ws={ws} tab="Sessions">
      <h1 className={`${PAGE_H1} mb-2`}>Shared sessions</h1>
      <p className="mb-5 max-w-prose text-[15px] text-(--text-2)">Sessions you shared from your machine with align share. <Link href={`/app/w/${ws}/sessions/excerpts`} className="text-(--accent-text) underline">Shared excerpts</Link></p>
      {holds.data?.holds.map((h) => (
        <HoldBanner key={h.goal.id} hold={h} goalTitle={h.goal.title} me={me.id} />
      ))}
      {act.reauth && (
        <SignInAgain me={me} next={`/app/w/${ws}/sessions`}>
          {act.reauth}
        </SignInAgain>
      )}
      {d.loading && !lists && <Loading />}
      <Err>{d.error ?? act.error}</Err>
      {alreadyDeleted && <Note>That session&apos;s shared history was already deleted, in another tab or window or from its machine, so it is no longer listed.</Note>}
      <div data-surface="sessions" className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
      <Panel eyebrow="Your machine" title="Yours">
        {lists?.mine.length === 0 && (
          <Note>
            You have not shared a session in this workspace. To share one, pair your machine with the align CLI (<Link href="/app/devices" className="text-(--accent-text) underline">Devices</Link>), then run ::align share in a Claude Code, Codex, Antigravity, Cursor, or Gemini CLI session.
          </Note>
        )}
        <ul className="divide-y divide-(--line)">
          {lists?.mine.map((s) => {
            const h = resolveSessionHonesty(s);
            return (
            <li key={s.session_key} className="py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[16px] font-medium text-(--text-1) [overflow-wrap:anywhere]">{s.title || s.repo_alias || `${formatCodingApp(s.harness)} session`}</span>
                <Pill>{formatCodingApp(s.harness)}</Pill>
                <Pill tone={s.state === "shared" ? "green" : s.state === "suspended" ? "amber" : s.ended_reason ? "red" : "neutral"}>
                  {s.ended_reason === "device_signed_out" ? "ended: device signed out" : s.ended_reason === "member_removed" ? "ended: left the workspace" : s.state === "stopped" ? "not shared" : s.state}
                </Pill>
                <EnforcementBadges h={h} />
                <StopStatusPills s={s.stop_status} stopped={s.agent_stopped} ended={!!s.ended_reason} />
              </div>
              <p className="mt-1 text-[14px] text-(--text-2)">
                Started {when(s.started_at)}.{" "}
                {/* A session no longer shared counts under nothing from then on: say so, never "Counting under: no goal". */}
                {s.state === "stopped" ? (
                  <>Sharing {s.ended_reason ? "ended" : "stopped"}{s.stopped_at ? ` ${when(s.stopped_at)}` : ""}, so nothing more counts</>
                ) : (
                  <>
                    Counting under: {goalText(s.current_epoch?.goal)}
                    {s.governing_goal ? `. Follows: ${goalText(s.governing_goal)}` : ""}
                  </>
                )}
                .{" "}
                {s.current_epoch && `${epochOriginLabel(s.current_epoch.origin)}. `}
                {s.last_epoch && `Last binding: ${epochOriginLabel(s.last_epoch.origin)}. `}
                {h.spendUnmeteredLocally
                  ? s.usage.requests > 0
                    ? `${count(s.usage.requests, "request", undefined, num)} observed; spend not metered locally.`
                    : "Spend not metered locally."
                  : `${count(s.usage.requests, "request", undefined, num)}, ${num(s.usage.input + s.usage.output)} input and output tokens.`}
              </p>
              {h.hostedToolCaveat && (
                <p className="mt-1 text-[13px] text-(--text-3) [overflow-wrap:anywhere]" data-hosted-tool-note>
                  {h.hostedToolCaveat}
                </p>
              )}
              {!h.canHardStop && s.state !== "stopped" && (
                <p className="mt-1 text-[13px] text-(--text-3)" data-enforcement-limit>
                  This connection cannot block tools or enforce a local stop.
                </p>
              )}
              {s.earlier_bindings.length > 0 && (
                <details className="mt-2 text-[14px] text-(--text-2)">
                  <summary className="min-h-[44px] cursor-pointer content-center font-medium text-(--text-1)">Earlier bindings</summary>
                  <ul className="space-y-2 border-l border-(--line) pl-3 [overflow-wrap:anywhere]">
                    {s.earlier_bindings.map((b, index) => (
                      <li key={index}>
                        <p className="text-(--text-1)">{b.goal ? goalText(b.goal) : "No goal"}</p>
                        <p>{b.origin ? epochOriginLabel(b.origin) : "Origin unknown"}</p>
                        <p>Started <time dateTime={b.starts_at}>{when(b.starts_at)}</time></p>
                        <p>Ended <time dateTime={b.ends_at}>{when(b.ends_at)}</time></p>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {s.state === "suspended" && <Note>The alignment this session counted under was revoked. Pick a goal for it on your machine to resume uploads.</Note>}
              {s.team_budget_label && <p className="my-2 text-[14px] text-(--text-2)">{s.team_budget_label}</p>}
              {s.ended_reason === "device_signed_out" && (
                <Note>
                  The machine that shared this session signed out of Align, so sharing ended and Stop or Resume can&apos;t reach it.
                  {s.agent_stopped ? " It stays stopped on that machine until it is shared again and you resume it here." : ""} To share it again, run align login on that machine, then
                  ::align share in the session. To keep it from being shared again, press Stop sharing for good.
                </Note>
              )}
              {s.ended_reason === "member_removed" && (
                <Note>
                  {/* Its machine's name wraps anywhere and what can't wrap is clipped inside the note (C11-2). */}
                  <span className="block overflow-hidden [overflow-wrap:anywhere]">
                    Sharing ended when you left this workspace (or were removed from it), so Stop or Resume can&apos;t reach it.
                    {s.agent_stopped ? " It stays stopped on your machine until it is shared again and you resume it here." : ""} {shareAgain(s)} To keep it from being shared again, press
                    Stop sharing for good.
                  </span>
                </Note>
              )}
              {refused?.key === s.session_key && <RowRefusal text={refused.text} />}
              <div className="mt-2 flex flex-wrap gap-2">
                {s.state !== "stopped" &&
                  (s.agent_stopped ? (
                    <Btn kind="secondary" disabled={act.busy} onClick={() => void stopOrResume(s.session_key, "resume")}>
                      Resume agent
                    </Btn>
                  ) : (
                    <Btn kind="secondary" disabled={act.busy || !h.canHardStop} onClick={() => void stopOrResume(s.session_key, "stop")}>
                      Stop agent
                    </Btn>
                  ))}
                {s.work_signals && (
                  <Btn kind="secondary" disabled={act.busy} onClick={() => void setNames(s.session_key, false)}>
                    Stop sharing file names
                  </Btn>
                )}
                {!s.work_signals && lists.names_available && s.state === "shared" && (
                  <Btn
                    kind="secondary"
                    disabled={act.busy}
                    onClick={() => {
                      if (window.confirm("Share file names from this session? File paths inside the repository, branch names, commit subjects and task labels go to Align. People who can read the session's goal can see them. You can turn this off here at any time.")) {
                        void setNames(s.session_key, true);
                      }
                    }}
                  >
                    Share file names
                  </Btn>
                )}
                {s.state !== "stopped" && (
                  <Btn
                    kind="secondary"
                    disabled={act.busy}
                    onClick={() => {
                      if (window.confirm("Stop sharing this session? Nothing more will be uploaded. What was already shared stays until you delete it.")) void post(s.session_key, "stop-sharing");
                    }}
                  >
                    Stop sharing
                  </Btn>
                )}
                {/* An ended session can still be stopped by its person, for good: it is then never shared again, from any
                    of their machines (W8; workspaces "Stopping a session that had ended"). */}
                {s.state === "stopped" && s.ended_reason && (
                  <Btn
                    kind="secondary"
                    disabled={act.busy}
                    onClick={() => {
                      if (window.confirm("Stop sharing this session for good? It won't be shared again, even if its machine runs ::align share. What was already shared stays until you delete it.")) {
                        void post(s.session_key, "stop-sharing");
                      }
                    }}
                  >
                    Stop sharing for good
                  </Btn>
                )}
                <Btn
                  kind="danger"
                  disabled={act.busy}
                  onClick={() => {
                    if (window.confirm("Delete this session's shared history? Its usage is removed from every total, so goal and team totals will change. This can't be undone.")) {
                      void del(s.session_key);
                    }
                  }}
                >
                  Delete shared history
                </Btn>
              </div>
            </li>
            );
          })}
        </ul>
        {lists && <ShowMore shown={lists.mine.length} total={lists.mine_total} busy={d.loading} onMore={more} />}
      </Panel>
      {everyone && (
        <Panel eyebrow="Workspace owners" title="Everyone's shared sessions (workspace owners)">
          <Note>As an owner you can stop or resume any shared session&apos;s agent. Titles and usage stay with each person.</Note>
          {everyone.length === 0 && <p className="text-[14px] text-(--text-2)">Nobody has shared a session in this workspace yet.</p>}
          <ul className="divide-y divide-(--line)">
            {everyone.map((s, i) => {
              const h = resolveSessionHonesty(s);
              return (
              <li key={s.session_key} data-session-row={s.session_key} className="flex flex-wrap items-center gap-2 py-2 text-[15px]">
                <span className="font-medium text-(--text-1)">{s.owner.name}</span>
                <span className="text-(--text-2)">{s.repo_alias ? `${s.repo_alias} (${formatCodingApp(s.harness)})` : `a ${formatCodingApp(s.harness)} session`}</span>
                {/* Titles stay private; the start time and the key's end tell one person's sessions apart (W3). */}
                <span className="font-mono text-[12.5px] text-(--text-3)" data-session-detail>
                  started {when(s.started_at)} · …{s.session_key.slice(-6)}
                </span>
                {s.origin_scope && (
                  <span className="text-[14px] text-(--text-2)">
                    {s.origin_scope === "last" && "Last binding: "}{epochOriginLabel(s.origin)}
                  </span>
                )}
                <EnforcementBadges h={h} />
                {refused?.key === s.session_key ? (
                  // Its sharing ended: no Stop or Resume reaches it any more, so none is offered.
                  <RowRefusal text={refused.text} />
                ) : (
                  <>
                    <StopStatusPills s={s.stop_status} stopped={s.agent_stopped} />
                    <span className="ml-auto">
                      {s.agent_stopped ? (
                        <Btn kind="secondary" disabled={act.busy} onClick={() => void stopOrResume(s.session_key, "resume", s, i)}>
                          Resume agent
                        </Btn>
                      ) : (
                        <Btn kind="secondary" disabled={act.busy || !h.canHardStop} onClick={() => void stopOrResume(s.session_key, "stop", s, i)}>
                          Stop agent
                        </Btn>
                      )}
                    </span>
                  </>
                )}
              </li>
              );
            })}
          </ul>
          {lists?.all && <ShowMore shown={lists.all.length} total={lists.all_total ?? 0} busy={d.loading} onMore={more} />}
        </Panel>
      )}
      </div>
    </Shell>
  );
}

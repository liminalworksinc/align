"use client";
import Link from "next/link";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import { keepPlace } from "../../../_ui/action-status";
import { useAddress } from "../../../_ui/address";
import { api, ApiError, Btn, Card, Err, Loading, Note, num, sentence, Shell, SignInAgain, useAction, useApi, ReadErr } from "../../../_ui/kit";
import { EmptyState, Panel, SelectInput, TextInput } from "../../../_ui/ds";
import { useLiveReload } from "../../../_ui/live";
import { HoldBanner, HoldControl, RELEASE_HINT, ReleaseControl, type Holds } from "../../../_ui/requests";
import type { Me } from "../../../_ui/server";
import { keepWish, useWish } from "../../../_ui/wish";
import type { Agent, AgentList, AgentState } from "@/lib/v2/agents";
import { agentsOnGoal } from "@/lib/v2/hold-words.mts";
import { agentName } from "@/lib/v2/plan-words.mts";
import { count, plural } from "@/lib/v2/plural.mts";
import { AgentRow, type RowActions } from "./agent-row";

// Agents: every shared session this person may see, the one Align last heard from first, with search and filters kept in
// the address; Stop and Resume on each; and Hold for each goal the person may hold. The rows and what each filter
// offers come from GET .../agents (lib/v2/agents.ts), the holds from GET .../holds.

type Data = AgentList & { names_available: boolean };

/** What a Stop or Resume answers. `already`: the agent was stopped before, and that stop stands. */
interface Sent {
  already?: Agent["stop_status"];
}

/** Stop and Resume refusals that mean the session's sharing ended since the page loaded: the list is read again and the
 *  refusal is shown at the session's row (E2E-WEB cycle 13 W2). */
const ENDED_CODES = new Set(["member_removed", "device_signed_out", "sharing_stopped"]);
interface Refused {
  row: Agent;
  text: string;
  index: number;
}

/** How many agents the list shows at first and adds with each Show more, and the most it shows (the server's limit). */
const PAGE = 50;
const MOST = 500;
/** How many goals the Hold panel shows before "Show all". */
const GOALS = 3;
/** "Last heard" and "Active" move with the clock, which nothing on the live stream says. */
const REREAD_MS = 60_000;

const FILTERS = ["q", "person", "goal", "app", "state"] as const;
const STATES: Record<AgentState, string> = { active: "Active", quiet: "Quiet", on_hold: "On hold", stopped: "Stopped", ended: "No longer shared" };

function Choice({ label, any, value, options, onChange }: { label: string; any: string; value: string; options: { id: string; name: string }[]; onChange: (v: string | null) => void }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-[13px] font-medium text-(--text-2)">
        {label}
      </label>
      <SelectInput id={id} value={value} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">{any}</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </SelectInput>
    </div>
  );
}

/** The words typed go to the address a moment after the last key, so the list is not read for every letter. */
function Search({ value, onChange }: { value: string; onChange: (v: string | null) => void }) {
  const id = useId();
  const [text, setText] = useState(value);
  const [from, setFrom] = useState(value);
  if (from !== value) {
    setFrom(value);
    if (text.trim() !== value) setText(value);
  }
  useEffect(() => {
    if (text.trim() === value) return;
    const t = setTimeout(() => onChange(text.trim() || null), 250);
    return () => clearTimeout(t);
  }, [text, value, onChange]);
  return (
    <div className="flex min-w-0 flex-col gap-1 max-sm:col-span-2">
      <label htmlFor={id} className="text-[13px] font-medium text-(--text-2)">
        Search
      </label>
      <TextInput id={id} type="search" data-agents-search value={text} maxLength={200} placeholder="Person, app, goal or folder" onChange={(e) => setText(e.target.value)} />
    </div>
  );
}

export default function Agents({ me, ws }: { me: Me; ws: string }) {
  const [params, setAddress] = useAddress();
  const [limit, setLimit] = useState(PAGE);
  const [olderLimit, setOlderLimit] = useState(PAGE);
  const older = params.get("older") === "1";
  const chosen = Object.fromEntries(FILTERS.map((k) => [k, params.get(k) ?? ""])) as Record<(typeof FILTERS)[number], string>;
  const filtered = FILTERS.some((k) => chosen[k]);
  const query = new URLSearchParams({ ...Object.fromEntries(FILTERS.filter((k) => chosen[k]).map((k) => [k, chosen[k]])), limit: String(limit), older: String(older ? olderLimit : 0) });
  const d = useApi<Data>(`/api/v2/workspaces/${ws}/agents?${query}`);
  // The list stays on the page while another one is read.
  const [last, setLast] = useState<{ ws: string; list: Data } | null>(null);
  if (d.data && d.data !== last?.list) setLast({ ws, list: d.data });
  const list = d.data ?? (last?.ws === ws ? last.list : null);
  const { reload } = d;
  useLiveReload(ws, ["sessions", "goals", "holds", "presence"], reload);
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && reload(), REREAD_MS);
    return () => clearInterval(t);
  }, [reload]);
  const holds = useApi<Holds>(`/api/v2/workspaces/${ws}/holds`);
  useLiveReload(ws, ["sessions", "goals", "holds", "presence"], holds.reload);

  const act = useAction();
  /** The session the last action was about: what went wrong is said at its row. */
  const [at, setAt] = useState<string | null>(null);
  const path = `/api/v2/workspaces/${ws}/sessions`;
  const [alreadyDeleted, setAlreadyDeleted] = useState(false);
  const [refused, setRefused] = useState<Refused | null>(null);
  /** Every action starts afresh: the note about an already deleted history is about that delete only (W5), and a
   *  refusal shown at a row is about that press only. */
  const fresh = (key: string) => {
    setAt(key);
    setAlreadyDeleted(false);
    setRefused(null);
  };
  /** Stop or Resume. Refused because the session's sharing ended since the page loaded (its person left, or its machine
   *  signed out): the list is read again, so no ended row keeps offering them, and the refusal is shown and focused at
   *  that session's row, kept in place though the session has left the list (W2). Without `row` the press came from a
   *  sign-in or the card above the list, and the keyboard goes on at the agent's row. */
  const send = (verb: "stop" | "resume", key: string, name: string, reason: string, row?: Agent, wished = false) =>
    act.run(
      async () => {
        fresh(key);
        try {
          return await api<Sent>(`${path}/${key}/${verb}`, { body: reason ? { reason } : {} });
        } catch (e) {
          if (!(e instanceof ApiError && ENDED_CODES.has(e.code)) || !row) throw e;
          setRefused({ row, text: e.message, index: Math.max(0, list?.agents.findIndex((x) => x.session_key === key) ?? 0) });
          return null;
        }
      },
      reload,
      {
        said: (sent) => {
          if (!sent) return "";
          if (verb === "resume") return `Resume sent to ${name}.`;
          if (!sent.already) return `Stop sent to ${name}${wished ? ", as you asked before you signed in again" : ""}. Align blocks its tools at its next step.`;
          const by = sent.already.by;
          return `${!by ? "Someone" : by.id === me.id ? "You" : by.name} had already stopped ${name}.${reason ? " Your reason was not added." : ""}`;
        },
        keep: () => keepWish(me, verb, ws, { key, name, reason }),
        next: row ? undefined : `[data-session-row="${key}"]`,
      },
    );
  // A stop asked for before a new sign-in is finished by itself; a resume is offered again, never pressed for the person.
  const [back, setBack] = useState<{ verb: "stop" | "resume"; key: string; name: string; reason: string } | null>(null);
  const wished = (verb: "stop" | "resume") => (typed: Record<string, unknown>, signedIn: boolean) => {
    const { key, name, reason } = typed as { key?: string; name?: string; reason?: string };
    if (!key || !name) return;
    if (verb === "stop" && signedIn) void send("stop", key, name, reason ?? "", undefined, true);
    else setBack({ verb, key, name, reason: reason ?? "" });
  };
  useWish(me, "stop", ws, wished("stop"));
  useWish(me, "resume", ws, wished("resume"));
  const offer = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (back) offer.current?.focus();
  }, [back]);

  const actions: RowActions = {
    busy: act.busy,
    stop: (a, reason) => send("stop", a.session_key, agentName(a), reason, a),
    resume: (a) => send("resume", a.session_key, agentName(a), "", a),
    // Names for one session: only its person, here, can turn them on (LIM-2529).
    names: (a, enabled) =>
      act.run(() => (fresh(a.session_key), api(`${path}/${a.session_key}/work-signals`, { method: "PUT", body: { enabled } })), reload, {
        said: `File names are ${enabled ? "now" : "no longer"} shared: ${agentName(a)}.`,
      }),
    stopSharing: (a) =>
      act.run(() => (fresh(a.session_key), api(`${path}/${a.session_key}/stop-sharing`, { body: {} })), reload, {
        said: `Sharing stopped: ${agentName(a)}. What was already shared stays until you delete it.`,
      }),
    // 410 history_deleted: it is already gone (deleted in another tab or window, or from the machine), so the deletion is
    // done, the row goes and the page says so instead of an error (Z3).
    remove: (a) =>
      act.run(
        async () => {
          fresh(a.session_key);
          try {
            await api(`${path}/${a.session_key}`, { method: "DELETE" });
            return true;
          } catch (e) {
            if (!(e instanceof ApiError && e.code === "history_deleted")) throw e;
            setAlreadyDeleted(true);
            return false;
          }
        },
        reload,
        { said: (deleted) => (deleted ? `Shared history deleted: ${agentName(a)}.` : "") },
      ),
  };
  const trouble = (act.reauth || act.error) && (
    <>
      {act.reauth && (
        <SignInAgain me={me} next={window.location.pathname + window.location.search}>
          {act.reauth}
        </SignInAgain>
      )}
      <Err>{act.error}</Err>
    </>
  );
  const atRow = [...(list?.agents ?? []), ...(list?.older ?? [])].some((a) => a.session_key === at);
  const row = (a: Agent) => (
    <AgentRow
      key={a.session_key}
      a={a}
      ws={ws}
      me={me.id}
      act={actions}
      refusal={refused?.row.session_key === a.session_key ? refused.text : null}
      trouble={at === a.session_key && trouble}
      namesAvailable={!!list?.names_available}
    />
  );
  /** The list, with a refused session that has left it kept where it was, shown with its refusal. */
  const shown = (() => {
    const rows = list?.agents ?? [];
    if (!refused || [...rows, ...(list?.older ?? [])].some((a) => a.session_key === refused.row.session_key)) return rows;
    return rows.toSpliced(refused.index, 0, refused.row);
  })();
  const none = !!list && list.all_total === 0 && shown.length === 0;
  const clear = () => {
    keepPlace("[data-agents-search]");
    setAddress(Object.fromEntries(FILTERS.map((k) => [k, null])));
  };
  const allGoals = params.get("goals") === "all";
  const goals = holds.data?.goals ?? [];

  return (
    <Shell me={me} ws={ws} tab="Agents">
      <h1 className={`${PAGE_H1} mb-2`}>Agents</h1>
      <p className="mb-5 max-w-prose text-[15px] text-(--text-2)">
        The sessions your team shares with this workspace.{list && !list.everyone ? " You see your own here; a workspace owner sees everyone's." : ""} To see every agent on this computer, run{" "}
        <code className="font-mono text-[14px] text-(--text-1)">align open</code>. Pieces of a session that people chose to share are under{" "}
        <Link href={`/app/w/${ws}/sessions/excerpts`} className="text-(--accent-text) underline">
          Shared text
        </Link>
        .
      </p>
      {back && (
        <Card>
          <p role="status" className="mb-3 text-[15px]">
            {back.verb === "stop" ? "Not stopped yet. Press Stop agent to finish." : "Not resumed yet. Press Resume agent to finish."} It is about {back.name}.
          </p>
          <div className="flex flex-wrap gap-2">
            <Btn
              ref={offer}
              disabled={act.busy}
              label={`${back.verb === "stop" ? "Stop" : "Resume"} agent: ${back.name}`}
              onClick={() => void send(back.verb, back.key, back.name, back.reason).then((ok) => ok && setBack(null))}
            >
              {back.verb === "stop" ? "Stop agent" : "Resume agent"}
            </Btn>
            <Btn
              kind="secondary"
              onClick={() => {
                keepPlace();
                setBack(null);
              }}
            >
              Leave it
            </Btn>
          </div>
        </Card>
      )}
      {!atRow && trouble}
      {alreadyDeleted && <Note>That session&apos;s shared history was already deleted, in another tab or window or from its machine, so it is no longer listed.</Note>}

      {/* When both fail, the list's own read says it, and its "Try again" reads both. */}
      {holds.error && !d.error && <ReadErr read={holds}>Align could not read which goals are on hold. {sentence(holds.error)}</ReadErr>}
      {holds.data?.holds.map((h) => (
        <HoldBanner key={h.goal.id} goal={h.goal} hold={h} listed me={me} agents={h.agents} release={h.can_hold && <ReleaseControl ws={ws} goal={h.goal} me={me} brief onDone={holds.reload} />} />
      ))}
      {holds.data?.holds.some((h) => h.can_hold) && (
        <p className="mb-5 text-[13px] text-(--text-3)" data-hold-hint>
          {RELEASE_HINT}
        </p>
      )}
      {goals.length > 0 && (
        <Panel title="Hold every agent on a goal" className="mb-4" padded={false}>
          <ul className="divide-y divide-(--line) overflow-hidden xl:grid xl:grid-cols-3 xl:divide-y-0">
            {(allGoals ? goals : goals.slice(0, GOALS)).map(({ goal, agents }) => (
              <li key={goal.id} data-hold-goal={goal.id} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3 xl:-ml-px xl:-mt-px xl:border-l xl:border-t xl:border-(--line)">
                <div className="min-w-0 flex-1 basis-40">
                  <Link href={`/app/w/${ws}/goals/${goal.id}`} className="text-[15px] font-medium text-(--text-1) underline-offset-4 hover:underline">
                    {goal.title}
                  </Link>
                  <p className="text-[13px] text-(--text-2)">{agentsOnGoal(agents)}</p>
                </div>
                <HoldControl ws={ws} goal={goal} me={me} hold={{ agents }} onDone={holds.reload} />
              </li>
            ))}
          </ul>
          {goals.length > GOALS && (
            <div className="border-t border-(--line) px-4 py-2">
              <Btn kind="secondary" expanded={allGoals} onClick={() => setAddress({ goals: allGoals ? null : "all" })}>
                {allGoals ? "Show fewer goals" : `Show all ${goals.length} goals`}
              </Btn>
            </div>
          )}
        </Panel>
      )}

      {d.loading && !list && <Loading />}
      <ReadErr read={{ ...d, reload: () => (reload(), holds.reload()) }} />
      {none && <EmptyState title={list.everyone ? "No agent shares with this workspace yet" : "You have not shared an agent with this workspace"} body={list.can_share ? <HowToShare /> : "Viewers can look at a workspace, but they can't share agents with it."} />}
      {list && !none && (
        <Panel padded={false}>
          <div className="grid grid-cols-2 gap-3 border-b border-(--line) px-4 py-3 sm:grid-cols-3 xl:grid-cols-[minmax(0,1.6fr)_repeat(4,minmax(0,1fr))]">
            <Search value={chosen.q} onChange={(q) => setAddress({ q })} />
            {list.everyone && <Choice label="Person" any="Everyone" value={chosen.person} options={list.choices.people} onChange={(person) => setAddress({ person })} />}
            <Choice
              label="Goal"
              any="All goals"
              value={chosen.goal}
              options={[...list.choices.goals, ...(list.choices.no_goal ? [{ id: "none", name: "No goal" }] : [])]}
              onChange={(goal) => setAddress({ goal })}
            />
            <Choice label="App" any="All apps" value={chosen.app} options={list.choices.apps} onChange={(app) => setAddress({ app })} />
            <Choice label="State" any="Any state" value={chosen.state} options={Object.entries(STATES).map(([id, name]) => ({ id, name }))} onChange={(state) => setAddress({ state })} />
          </div>
          <div className="px-4">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-(--line) py-2">
              <p role="status" className="text-[13px] text-(--text-2)" data-agents-count>
                {filtered
                  ? `${count(list.total + list.older_total, "agent matches", "agents match", num)} of ${num(list.all_total)}, the latest heard from first.`
                  : `${count(list.total, "agent", undefined, num)} heard from in the last day, the latest first.`}{" "}
                Active: heard from in the last 15 minutes. Quiet: not since then.
              </p>
              {filtered && (
                <Btn kind="secondary" onClick={clear}>
                  Clear search and filters
                </Btn>
              )}
            </div>
            {shown.length > 0 && (
              <ul aria-label="Agents heard from in the last day" className="divide-y divide-(--line)" aria-busy={d.loading}>
                {shown.map(row)}
              </ul>
            )}
            {shown.length === 0 && <p className="py-4 text-[14px] text-(--text-2)">{filtered ? "No agent heard from in the last day matches." : "Align has not heard from an agent in the last day."}</p>}
            <ShowMore shown={list.agents.length} total={list.total} onMore={() => setLimit((n) => Math.min(MOST, n + PAGE))} />
            {list.older_total > 0 && (
              <div className="border-t border-(--line) py-3" data-older-agents>
                <Btn kind="secondary" expanded={older} onClick={() => setAddress({ older: older ? null : "1" })}>
                  {older ? "Hide" : "Show"} {count(list.older_total, "agent", undefined, num)} not heard from in a day
                </Btn>
                {older && (
                  <>
                    <ul aria-label="Agents not heard from in a day" className="divide-y divide-(--line)" aria-busy={d.loading}>
                      {list.older.map(row)}
                    </ul>
                    <ShowMore shown={list.older.length} total={list.older_total} onMore={() => setOlderLimit((n) => Math.min(MOST, n + PAGE))} />
                  </>
                )}
              </div>
            )}
          </div>
        </Panel>
      )}
      {list && list.all_total > 0 && list.mine_total === 0 && (
        <Note>
          None of these is yours. <HowToShare />
        </Note>
      )}
    </Shell>
  );
}

const HowToShare = (): ReactNode => (
  <>
    To share one, connect your computer with the align CLI (
    <Link href="/app/devices" className="text-(--accent-text) underline">
      Your computers
    </Link>
    ) and run align install on it, then run ::align share in a Claude Code, Codex, Antigravity, Cursor, or Gemini CLI session.
  </>
);

/** Under a list that shows only its first agents: how many there are, and more of them. The keyboard goes on at the
 *  first agent it adds. */
function ShowMore({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const asked = useRef<{ list: Element; had: number } | null>(null);
  useEffect(() => {
    const added = asked.current?.list.children[asked.current.had];
    if (!(added instanceof HTMLElement)) return;
    asked.current = null;
    added.focus({ preventScroll: true });
  }, [shown]);
  if (!shown || total <= shown) return null;
  return (
    <div ref={box} className="flex flex-wrap items-center gap-3 border-t border-(--line) py-3">
      <p className="text-[14px] text-(--text-2)" data-list-cut>
        Showing {num(shown)} of {num(total)}.{shown >= MOST && ` Search or a filter finds the other ${plural(total - shown, "one", num(total - shown))}.`}
      </p>
      {shown < MOST && (
        <Btn
          kind="secondary"
          onClick={() => {
            const list = box.current?.previousElementSibling;
            if (list) asked.current = { list, had: list.children.length };
            onMore();
          }}
        >
          Show more
        </Btn>
      )}
    </div>
  );
}

"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { keepPlace, pressed } from "../../../_ui/action-status";
import { FormField, Panel, SelectInput, TextArea, TextInput } from "../../../_ui/ds";
import { ApiError, api, Btn, Loading, Note, ReadErr, scrollToLinkedSection, usd, useApi } from "../../../_ui/kit";
import { NoticeBox, useNotice } from "../../../_ui/notice";
import type { Goal, MySession, WsDetail } from "../../../_ui/types";
import { noBudgetWords } from "@/lib/v2/budget-words.mts";
import { spendMonth } from "@/lib/v2/spend-month";
import type { BudgetBurn, BudgetRequestView } from "@/lib/v2/budgets";

type Groups = { waiting_on_me: BudgetRequestView[]; mine: BudgetRequestView[]; others: BudgetRequestView[]; next_cursor: string | null };
export type HomeBudgets = Pick<Groups, "waiting_on_me" | "mine" | "next_cursor">;
type HomeTeam = { team: { id: string; name: string } | null; teams: { id: string; name: string }[]; can_choose: boolean };
const monthLabel = (month: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(`${month}-01T00:00:00Z`));
const when = (at: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(at));
const thisMonth = () => new Date().toISOString().slice(0, 7);
const base = (ws: string) => `/api/v2/workspaces/${ws}`;
const day = (at: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(at));
const NO_GOAL = "Spent on work with no goal";
const dollars = (v: number | null | undefined) => v == null ? "" : v / 1_000_000;
const amount = (v: number | null, bound?: string | null) => v === null ? "Unknown" : `${bound === "lower" ? "At least " : bound === "upper" ? "At most " : ""}${usd(v)}`;
export const budgetHref = (ws: string, r: Pick<BudgetRequestView, "id" | "team" | "month">) => `/app/w/${ws}/spend?team=${encodeURIComponent(r.team.id)}&month=${r.month}&request=${encodeURIComponent(r.id)}`;

/** Keep the person's draft and visible refusal, and read current permissions again after a refused decision. */
function useBudgetWrite(after: () => void, key: string) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useNotice(key);
  const writing = useRef(false);
  const write = async (path: string, body?: unknown, method = "POST", recorded?: (data: unknown) => void) => {
    if (writing.current) return false;
    writing.current = true;
    const ended = pressed();
    setBusy(true); setNotice(null);
    try {
      const result = await api(path, { method, ...(body === undefined ? {} : { body }) });
      recorded?.(result);
      setNotice({ kind: "done", text: "Recorded. Read the updated record below." }); after(); ended(true, null); return true;
    } catch (e) {
      const messages: Record<string, string> = { stale_revision: "This request changed after you read it. Read the updated record and decide again.", month_closed: "This month has ended. Its budget cannot change.", budget_missing: "This team has no budget this month.", too_many_waiting_requests: "You already have five budget requests waiting for this team this month. Wait for a decision or withdraw one.", not_an_approver: "A different eligible person must decide this request.", wrong_state: "This request has already changed. Read its current record below.", no_eligible_approver: "No other owner is eligible to decide a second look.", read_only: "Viewers cannot change budgets or requests.", not_found: "You cannot read this team or request.", rate_limited: "Too many budget requests were recorded in the last hour. Try again later.", bad_request: "Check the fields and try again." };
      setNotice({ kind: "refused", text: `Not recorded. ${e instanceof ApiError ? messages[e.code] ?? "This action is unavailable. Read the updated record below." : "Align could not be reached. Try again."}` }); after(); ended(false); return false;
    } finally { writing.current = false; setBusy(false); }
  };
  return { busy, notice, write };
}

function BudgetLinks({ ws, rows }: { ws: string; rows: BudgetRequestView[] }) {
  return <ul className="divide-y divide-(--line)">{rows.map((r) => <li key={r.id} className="py-2 text-[14px] [overflow-wrap:anywhere]">
    <Link className="inline-flex min-h-[44px] items-center text-(--accent-text) underline" href={budgetHref(ws, r)}>Review budget request for {r.team.name}</Link>
    <p>{r.requester.name} asked for {usd(r.amount_usd_micros)} estimated at list price. {r.state_note}</p>
    <p>{r.filing_note}</p>
    <p className="text-(--text-2)">Requested budget: {r.team.name}, {monthLabel(r.month)} UTC.</p>
    {r.decision_unavailable_reason && <p>{r.decision_unavailable_reason}</p>}
    {r.second_look_unavailable_reason && r.state === "declined" && <p>{r.second_look_unavailable_reason}</p>}
  </li>)}</ul>;
}

export function BudgetRequestsTab({ ws, reloadToken = 0 }: { ws: string; reloadToken?: number }) {
  const [month, setMonth] = useState(thisMonth), [cursor, setCursor] = useState("");
  const d = useApi<Groups>(`${base(ws)}/budget-requests?month=${month}&limit=50&cursor=${encodeURIComponent(cursor)}`);
  const { reload } = d;
  useEffect(() => {
    if (reloadToken) reload();
  }, [reloadToken, reload]);
  const rows = d.data ? [...new Map([...d.data.waiting_on_me, ...d.data.mine, ...d.data.others].map((r) => [r.id, r])).values()] : [];
  return <Panel title="Budget requests" className="my-5">
    <FormField label="Request month (UTC)"><TextInput type="month" value={month} onChange={(e) => { setMonth(e.target.value); setCursor(""); }} /></FormField>
    {d.loading && <Loading />}<ReadErr read={d} />
    {!d.error && d.data && (rows.length ? <BudgetLinks ws={ws} rows={rows} /> : <p>No budget requests yet.</p>)}
    {d.data?.next_cursor && <Btn kind="secondary" onClick={() => { keepPlace(); setCursor(d.data!.next_cursor!); }}>Next page</Btn>}{cursor && <Btn kind="secondary" onClick={() => { keepPlace(); setCursor(""); }}>First page</Btn>}
  </Panel>;
}

/** What a saved choice says until it changes again, also after a reload: `version` names the state it was saved as. */
function useSaved(key: string) {
  const [version, setVersion] = useState<string | null>(() => { try { return sessionStorage.getItem(key); } catch { return null; } });
  const save = (v: string) => { setVersion(v); try { sessionStorage.setItem(key, v); } catch { /* storage unavailable */ } };
  return [version, save] as const;
}

/** The team budget Spend reads: the first screen's fact and the section below it show the same one. It starts with the
 *  address's team (a budget request's link), then the reader's own, then the first team whose budget they may read. */
export function useBudget(ws: string, workspace: ReturnType<typeof useApi<WsDetail>>) {
  const detail = workspace.data;
  const query = useSearchParams();
  const home = useApi<HomeTeam>(`${base(ws)}/spend/home-team`);
  const [chosen, setTeam] = useState(query.get("team") ?? "");
  const [month, setMonth] = useState(query.get("month") ?? thisMonth());
  const teams = detail?.teams.filter((t) => detail.role === "owner" || t.my_role !== null) ?? [];
  const team = chosen || (home.loading ? "" : home.data?.team?.id || teams[0]?.id) || "";
  const burn = useApi<BudgetBurn>(team && month ? `${base(ws)}/teams/${team}/budget?month=${encodeURIComponent(month)}` : null);
  // The list of requests is read by the section: this number tells it to read again.
  const [token, setToken] = useState(0);
  const reloadBurn = burn.reload;
  const reload = useCallback(() => { reloadBurn(); setToken((n) => n + 1); }, [reloadBurn]);
  return { workspace, ready: !!detail && !home.loading, home, teams, team, setTeam, month, setMonth, burn, token, reload };
}
type Budget = ReturnType<typeof useBudget>;

/** The budget's state in the first screen: spent, of how much, and what comes next. */
export function BudgetFact({ b }: { b: Budget }) {
  const r = !b.burn.error ? b.burn.data : null;
  const month = r && (r.month === thisMonth() ? "this month" : `in ${monthLabel(r.month)}`);
  const over = r && r.remaining_usd_micros !== null && r.remaining_usd_micros < 0;
  const see = <a href="#team-budget" className="inline-flex items-center font-medium text-(--accent-text) underline-offset-2 hover:underline max-sm:min-h-[44px]">{r?.can.manage ? r.budget ? "See or change it" : "Set a budget" : "See the budget"}</a>;
  return <div className="min-w-0 bg-(--bg-panel) px-4 py-3" data-budget-fact>
    <dt className="text-[13px] text-(--text-2) [overflow-wrap:anywhere]">{r ? `Budget of ${r.team.name} ${month}` : "Team budget"}</dt>
    <dd>
      <span className="text-[22px] font-semibold tabular-nums text-(--text-1)">{r ? r.budget ? `${amount(r.estimated_spend_usd_micros, r.spend_bound)} of ${usd(r.effective_budget_usd_micros ?? 0)}` : "Not set" : b.burn.error || (b.workspace.error && !b.ready) ? "Unknown" : b.ready && !b.team ? "None" : "…"}</span>
      {b.ready && !b.team && <p className="text-[13px] text-(--text-2)">You are in no team, so there is no budget for you to read.</p>}
      {r && <p className="text-[13px] text-(--text-2)">
        {!r.budget && `${amount(r.estimated_spend_usd_micros, r.spend_bound)} spent. `}
        {r.budget && r.remaining_usd_micros !== null && <span className={over || r.reached_thresholds?.length ? "text-(--st-retry)" : ""}>{over ? `${usd(-r.remaining_usd_micros)} over. ` : `${amount(r.remaining_usd_micros, r.remaining_bound)} left. `}</span>}
        {r.budget && !over && r.runs_out_at && `At this pace it is reached on ${day(r.runs_out_at)}. `}
        {see}
      </p>}
    </dd>
  </div>;
}

/** Who pays for this person's work with no goal: one line, and a choice for a person in several teams. */
function PayingTeam({ ws, home }: { ws: string; home: Budget["home"] }) {
  const [open, setOpen] = useState(false);
  const [saved, save] = useSaved(`align.homeTeamSaved:${ws}`);
  const action = useBudgetWrite(home.reload, `home-team:${ws}`);
  const field = useRef<HTMLFormElement>(null);
  useEffect(() => { if (open) field.current?.querySelector("select")?.focus(); }, [open]);
  const h = home.data;
  return <div className="mt-4 border-t border-(--line) pt-4 text-[14px]" data-paying-team>
    <ReadErr read={home} />
    {h && <>
      <p className="mb-2 text-(--text-2)">Team that pays for work with no goal: <strong className="font-medium text-(--text-1)">{h.team ? h.team.name : "none"}</strong>. {h.can_choose ? "This is your own choice, for your own work. A change counts for work that starts after it." : h.team ? "It is the only team you are in." : "You are in no team, so nobody's budget pays for your work with no goal."}</p>
      {h.can_choose && <Btn kind="secondary" expanded={open} onClick={() => setOpen(!open)}>Change the team that pays</Btn>}
      {open && h.can_choose && <form ref={field} className="mt-3 flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void action.write(`${base(ws)}/spend/home-team`, { team_id: new FormData(e.currentTarget).get("team_id") }, "PUT", (result) => { save((result as HomeTeam).team!.id); setOpen(false); }); }}>
        <FormField label="Team that pays for work with no goal"><SelectInput name="team_id" defaultValue={h.team?.id} key={h.team?.id}>{h.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</SelectInput></FormField>
        <Btn type="submit" disabled={action.busy}>Save</Btn>
      </form>}
    </>}
    <div className="mt-3">{action.notice?.kind === "refused" ? <NoticeBox notice={action.notice} /> : saved && saved === h?.team?.id && <NoticeBox notice={{ kind: "done", text: `Saved. ${h.team.name} pays for your work with no goal that starts from now on.` }} />}</div>
  </div>;
}

export function TeamBudgets({ ws, b }: { ws: string; b: Budget }) {
  return <section id="team-budget" ref={scrollToLinkedSection} data-team-spending className="min-w-0 scroll-mt-4 [overflow-wrap:anywhere]">
    <Panel title="Team budget" className="mb-4">
      <p className="mb-3 max-w-prose text-[14px] text-(--text-2)">The goal&apos;s team pays for work that counts toward a goal. Work with no goal is paid by the team its person had chosen when that work started. Amounts are estimates at list price, and agents keep working when a budget is reached. A running session can act on a figure up to five minutes old.</p>
      {!b.ready ? b.workspace.error ? <ReadErr read={b.workspace} /> : <Loading /> : b.teams.length === 0 ? <p className="text-[14px]">No team budgets are available to you.</p> : <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <FormField label="Budget team"><SelectInput value={b.team} onChange={(e) => b.setTeam(e.target.value)}>{!b.team && <option value="">Choose a team</option>}{b.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</SelectInput></FormField>
        <FormField label="Budget month (UTC)"><TextInput type="month" value={b.month} onChange={(e) => b.setMonth(e.target.value)} min="0001-01" max="9999-12" /></FormField>
      </div>}
      {b.team && b.month && <TeamMonth key={`${b.team}:${b.month}`} ws={ws} b={b} />}
      <PayingTeam ws={ws} home={b.home} />
    </Panel>
    {b.team && b.month && <RequestList key={`${b.team}:${b.month}`} ws={ws} b={b} />}
  </section>;
}

function TeamMonth({ ws, b }: { ws: string; b: Budget }) {
  const [open, setOpen] = useState<"budget" | "ask" | null>(null);
  // A read that failed on the way keeps what was read, and an open form with what is typed in it.
  const r = b.burn.status === 403 || b.burn.status === 404 ? null : b.burn.data;
  const [saved, save] = useSaved(`align.budgetSaved:${ws}:${b.team}:${b.month}`);
  const version = r?.budget?.updated_at ?? r?.history.at(-1)?.id;
  const toggle = (which: "budget" | "ask") => setOpen(open === which ? null : which);
  if (!r) return <div className="mt-4">{b.burn.loading && <Loading />}<ReadErr read={b.burn} /></div>;
  const facts: [string, string][] = [
    ["Budget", r.budget ? usd(r.budget.amount_usd_micros) : "Not set"],
    ["Budget with approved extra", r.budget ? amount(r.effective_budget_usd_micros) : "No budget"],
    ["Spent, at list price", amount(r.estimated_spend_usd_micros, r.spend_bound)],
    ["Left", r.budget ? amount(r.remaining_usd_micros, r.remaining_bound) : "No budget"],
    ["Expected by the end of the month", r.budget ? amount(r.forecast_usd_micros, r.forecast_bound) : "No budget"],
    ["Allowance left this month", r.allowance_remaining_usd_micros === null ? "No allowance" : usd(r.allowance_remaining_usd_micros)],
    [NO_GOAL, amount(r.no_goal.estimated_spend_usd_micros, r.no_goal.spend_bound)],
  ];
  return <div className="mt-4">
    <ReadErr read={b.burn} />
    <h3 className="font-medium">{r.team.name}, {monthLabel(b.month)} UTC</h3>
    {r.team_member_count < 3 && <p className="text-[14px]">Team totals can reveal one person&apos;s spend when the team has fewer than three members.</p>}
    {!r.budget && <p className="text-[14px]">{r.previous_budget ? noBudgetWords(r.team.name, r.month, r.previous_budget) : "No team budget for this month."}</p>}
    {(r.reached_thresholds ?? []).map((threshold) => <p key={threshold} data-budget-threshold={threshold} className="my-2 text-[14px]">
      {r.team.name} has reached {threshold}% of its budget {r.month === thisMonth() ? "this month" : `for ${monthLabel(r.month)} UTC`}, estimated at list price. Read on {when(r.as_of)}.
    </p>)}
    <dl className="my-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-burn>
      {facts.map(([label, value]) => <div key={label}><dt className="text-[13px] text-(--text-2)">{label}</dt><dd className="font-medium text-(--text-1)">{value}
        {label === NO_GOAL && r.no_goal.few_contributors && <p className="text-[13px] font-normal">Spend with no goal may come from fewer than three people this month, so it can reveal one person&apos;s spend.</p>}
      </dd></div>)}
    </dl>
    <p className="text-[13px] text-(--text-3)">{r.pricing_note} {r.unpriced_requests === null ? `The complete unpriced count is unknown; ${r.known_unpriced_requests} known.` : r.unpriced_requests === 0 ? "0 unpriced requests." : null} {r.runs_out_at && `Estimated date the budget is reached: ${when(r.runs_out_at)}.`} Read on {when(r.as_of)}.</p>
    <div className="mt-3">
      {version && saved === version && <NoticeBox notice={{ kind: "done", text: r.budget ? "Budget saved." : "Budget removed." }} />}
      {(r.can.manage || r.can.request) && <div className="flex flex-wrap gap-3">
        {r.can.manage && <Btn kind="secondary" expanded={open === "budget"} onClick={() => toggle("budget")}>{r.budget ? "Change budget" : "Set budget"}</Btn>}
        {r.can.request && <Btn kind="secondary" expanded={open === "ask"} onClick={() => toggle("ask")}>Ask for more</Btn>}
      </div>}
      {open === "budget" && r.can.manage && <BudgetForm key={r.budget?.updated_at ?? "absent"} ws={ws} r={r} onSaved={(v) => { save(v); setOpen(null); }} after={b.reload} />}
      {open === "ask" && r.can.request && <RequestForm ws={ws} r={r} after={b.reload} />}
    </div>
    {r.history.length > 0 && <details className="mt-3"><summary className="min-h-[44px] cursor-pointer py-2 text-[14px]">Budget history</summary><ul>{r.history.map((h, i) => <li key={h.id} className="py-2 text-[14px]">{h.actor.name} {!i && h.action === "removed" ? "chose no budget for this month" : `${h.action} the budget`} {when(h.at)}. {h.amount_usd_micros !== null && <>Budget {usd(h.amount_usd_micros)}; allowance per request {h.allowance_usd_micros === null ? "none" : usd(h.allowance_usd_micros)}, per month {h.allowance_ceiling_usd_micros === null ? "none" : usd(h.allowance_ceiling_usd_micros)}.</>}</li>)}</ul></details>}
  </div>;
}

function RequestList({ ws, b }: { ws: string; b: Budget }) {
  const [cursor, setCursor] = useState("");
  const requests = useApi<Groups>(`${base(ws)}/teams/${b.team}/budget-requests?month=${encodeURIComponent(b.month)}&limit=50&cursor=${encodeURIComponent(cursor)}`);
  const { reload } = requests;
  useEffect(() => { if (b.token) reload(); }, [b.token, reload]);
  const rows = requests.data ? [...new Map([...requests.data.waiting_on_me, ...requests.data.mine, ...requests.data.others].map((r) => [r.id, r])).values()] : [];
  return <Panel title="Requests for this team and month" className="mb-4">
    {requests.loading && <Loading />}<ReadErr read={requests} />
    {!requests.error && requests.data && (rows.length ? <BudgetLinks ws={ws} rows={rows} /> : <p>No budget requests for this month.</p>)}
    {requests.data?.next_cursor && <Btn kind="secondary" onClick={() => { keepPlace(); setCursor(requests.data!.next_cursor!); }}>Next page</Btn>}{cursor && <Btn kind="secondary" onClick={() => { keepPlace(); setCursor(""); }}>First page</Btn>}
  </Panel>;
}

function moneyError(value: FormDataEntryValue | null, label: string, positive = false, optional = false) {
  const text = String(value ?? "").trim();
  if (!text) return optional ? null : `Enter ${label}${positive ? "." : ", or enter 0 explicitly."}`;
  const n = Number(text);
  return !/^\d+(?:\.\d{1,2})?$/.test(text) || !Number.isFinite(n) || n < (positive ? 0.01 : 0) || n > 1_000_000 ? `Enter ${label} in dollars and cents${positive ? ", greater than zero" : ""}, up to 1,000,000.` : null;
}
const reasonError = (value: FormDataEntryValue | null, missing: string) => !String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b]/g, "").trim() ? missing : null;
/** True when a field is wrong; the first one takes the keyboard. */
const refuses = (form: HTMLFormElement, errors: Record<string, string | null>) => {
  const name = Object.keys(errors).find((k) => errors[k]);
  if (name) (form.elements.namedItem(name) as HTMLElement | null)?.focus();
  return !!name;
};

function BudgetForm({ ws, r, onSaved, after }: { ws: string; r: BudgetBurn; onSaved: (version: string) => void; after: () => void }) {
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const action = useBudgetWrite(after, `budget:${ws}:${r.team.id}:${r.month}`), path = `${base(ws)}/teams/${r.team.id}/budget?month=${r.month}`;
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { form.current?.querySelector("input")?.focus(); }, []);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const f = new FormData(e.currentTarget);
    const errors = { amount: moneyError(f.get("amount"), "the budget amount"), allowance: moneyError(f.get("allowance"), "the allowance", false, true), ceiling: moneyError(f.get("ceiling"), "the allowance per month", false, true) };
    if (f.get("ceiling") && !f.get("allowance")) errors.allowance = "Enter an allowance per request before the allowance per month.";
    setErrors(errors); if (refuses(e.currentTarget, errors)) return;
    void action.write(path, { amount_usd: Number(f.get("amount")), allowance_usd: f.get("allowance") === "" ? null : Number(f.get("allowance")), allowance_ceiling_usd: f.get("ceiling") === "" ? null : Number(f.get("ceiling")) }, "PUT", (data) => onSaved((data as BudgetBurn).budget!.updated_at));
  };
  return <form ref={form} noValidate onSubmit={submit} className="mt-4 grid gap-3" data-budget-form>
    <h3 className="font-medium">{r.budget ? "Change budget" : "Set budget"}</h3>
    <FormField label="Budget for the month (USD), required" error={errors.amount}><TextInput name="amount" required type="number" min="0" max="1000000" step="0.01" defaultValue={dollars(r.budget?.amount_usd_micros)} /></FormField>
    <FormField label="Allowance per request (USD)" optional error={errors.allowance} hint="A request for more, up to this amount, is approved automatically."><TextInput name="allowance" type="number" min="0" max="1000000" step="0.01" defaultValue={dollars(r.budget?.allowance_usd_micros)} /></FormField>
    <FormField label="Allowance per month (USD)" optional error={errors.ceiling} hint="The most that is approved automatically in the month. Left blank, it is the allowance per request. What was approved this month already counts."><TextInput name="ceiling" type="number" min="0" max="1000000" step="0.01" defaultValue={dollars(r.budget?.allowance_ceiling_usd_micros)} /></FormField>
    <div className="flex flex-wrap gap-3"><Btn type="submit" disabled={action.busy}>Save budget</Btn>{r.budget && <Btn kind="secondary" disabled={action.busy} onClick={() => void action.write(path, undefined, "DELETE", (data) => onSaved((data as BudgetBurn).history.at(-1)!.id))}>Remove budget</Btn>}</div>
    {action.notice?.kind === "refused" && <NoticeBox notice={action.notice} />}
  </form>;
}

function RequestForm({ ws, r, after }: { ws: string; r: BudgetBurn; after: () => void }) {
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const action = useBudgetWrite(after, `budget-request:${ws}:${r.team.id}`);
  const goals = useApi<{ goals: Goal[] }>(`${base(ws)}/goals`);
  const sessions = useApi<{ mine: MySession[] }>(`${base(ws)}/sessions`);
  const first = useRef<HTMLFormElement>(null);
  useEffect(() => { first.current?.querySelector("input")?.focus(); }, []);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const form = e.currentTarget, f = new FormData(form);
    const errors = { amount: moneyError(f.get("amount"), "the requested amount", true), reason: reasonError(f.get("reason"), "Explain why this request is needed.") };
    setErrors(errors); if (refuses(form, errors)) return;
    void action.write(`${base(ws)}/teams/${r.team.id}/budget-requests`, { amount_usd: Number(f.get("amount")), reason: f.get("reason"), goal_id: f.get("goal") || null, session_keys: f.getAll("sessions") }, "POST", () => { form.reset(); setErrors({}); });
  };
  return <form ref={first} noValidate onSubmit={submit} className="mt-4 grid gap-3" data-budget-request-form>
    <h3 className="font-medium">Ask for more from {r.team.name}&apos;s budget</h3>
    <FormField label="Amount requested (USD), required" error={errors.amount}><TextInput type="number" name="amount" min="0.01" max="1000000" step="0.01" /></FormField>
    <FormField label="Why more is needed, required" error={errors.reason}><TextArea name="reason" maxLength={1000} /></FormField>
    <FormField label="Goal this work serves" optional hint="Its spend still counts toward that goal's team, even if you ask a different team here."><SelectInput name="goal"><option value="">No linked goal</option>{goals.data?.goals.map((g) => <option value={g.id} key={g.id}>{g.title} ({g.team?.name ?? "no team"})</option>)}</SelectInput></FormField>
    <ReadErr read={goals} /><ReadErr read={sessions} />
    <fieldset className="min-w-0"><legend className="text-[13px] font-medium">Your shared sessions, optional</legend>{sessions.data?.mine.filter((s) => s.state === "shared").map((s) => <label key={s.session_key} className="flex min-h-[44px] items-start gap-2 py-2 text-[14px]"><input type="checkbox" name="sessions" value={s.session_key} className="mt-1" /><span>{s.title || s.repo_alias || `${s.harness} session`} · {when(s.started_at)}<span className="block text-(--text-2)">{s.team_budget_label}</span></span></label>)}</fieldset>
    <p className="max-w-prose text-[13px] text-(--text-2)">{r.budget?.allowance_usd_micros ? `Up to ${usd(r.budget.allowance_usd_micros)} is approved automatically, while the month's allowance lasts. ` : ""}Someone else decides every other request, never the person who asks. Agents keep working meanwhile.</p>
    <div><Btn type="submit" disabled={action.busy}>Send budget request</Btn></div>{action.notice && <NoticeBox notice={action.notice} />}
  </form>;
}

export function BudgetRequestRecord({ ws, id, onChanged }: { ws: string; id: string; onChanged?: () => void }) {
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const d = useApi<BudgetRequestView>(`${base(ws)}/budget-requests/${id}`);
  const action = useBudgetWrite(() => { d.reload(); onChanged?.(); }, `budget-request:${id}`);
  // As above: a failed read keeps a form that is being filled in.
  const r = d.status === 403 || d.status === 404 ? null : d.data;
  // It is what the address asks for, so it is where the page starts.
  const heading = useRef<HTMLHeadingElement>(null), here = !!r;
  useEffect(() => { if (here) heading.current?.focus(); }, [here]);
  const decide = (e: FormEvent<HTMLFormElement>, verb: "approve" | "decline") => {
    e.preventDefault(); if (!r) return; const f = new FormData(e.currentTarget);
    const errors: Record<string, string | null> = verb === "approve" ? { amount: moneyError(f.get("amount"), "the approved amount", true), expiry: !f.get("expiry") || !Number.isFinite(Date.parse(`${f.get("expiry")}:00.000Z`)) || Date.parse(`${f.get("expiry")}:00.000Z`) <= Date.now() || Date.parse(`${f.get("expiry")}:00.000Z`) > spendMonth(r.month).end ? "Enter a future UTC time within this month." : null } : { reason: reasonError(f.get("reason"), "Say why you decline.") };
    if (verb === "approve" && Math.round(Number(f.get("amount")) * 100) * 10_000 > r.amount_usd_micros) errors.amount = "The approved amount cannot exceed the requested amount.";
    setErrors(errors); if (refuses(e.currentTarget, errors)) return;
    void action.write(`${base(ws)}/budget-requests/${id}/${verb}`, { revision: r.revision, ...(verb === "approve" ? { amount_usd: Number(f.get("amount")), expires_at: `${f.get("expiry")}:00.000Z`, note: f.get("note") } : { reason: f.get("reason") }) });
  };
  return <div data-budget-request={id}><Panel title="Budget request" className="mb-4">
    {d.loading && <Loading />}<ReadErr read={d} />{action.notice && <NoticeBox notice={action.notice} />}
    {r && <>
      <h3 ref={heading} tabIndex={-1} className="scroll-mt-4 rounded-(--radius-s) font-medium focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-(--focus)">{r.requester.name} asked for {usd(r.amount_usd_micros)}, estimated at list price.</h3>
      <Note>Requested team budget: {r.team.name}, {monthLabel(r.month)} UTC.</Note>
      <p>{r.filing_note}</p>
      <p>{r.state_note}</p><p className="my-3 whitespace-pre-wrap">{r.reason}</p>
      {r.goal && <Link className="text-(--accent-text) underline" href={`/app/w/${ws}/goals/${r.goal.id}`}>Linked goal: {r.goal.title}</Link>}
      {r.goal_hidden && <p>The linked goal is not visible to you.</p>}
      <p className="text-[13px] text-(--text-2)">Requested {when(r.created_at)}. {r.session_count} attached {r.session_count === 1 ? "session" : "sessions"}.</p>
      {r.authority_label && <p>{r.authority_label} Extra budget {amount(r.approved_usd_micros)}, until {r.expires_at ? when(r.expires_at) : "unknown"}.</p>}
      <ul className="my-3 divide-y divide-(--line)" data-budget-decisions>{r.decisions.map((v) => <li key={v.round} className="py-2 text-[14px]">{v.round === 2 ? "Second look. " : ""}{v.actor.name} {v.decision === "granted" ? "granted this request as an approver" : "declined this request as an approver"} {when(v.at)}.{v.amount_usd_micros !== null && <> Extra budget {usd(v.amount_usd_micros)} until {v.expires_at ? when(v.expires_at) : "unknown"}.</>}<p className="whitespace-pre-wrap">{v.note}</p></li>)}</ul>
      {r.decision_unavailable_reason && <Note>{r.decision_unavailable_reason}</Note>}
      {r.state === "waiting" && r.approvers.length > 0 && <p className="my-3 text-[14px]">Waiting on one of: {r.approvers.map((a) => a.name).join(", ")}.</p>}
      {r.can.approve && <form noValidate onSubmit={(e) => decide(e, "approve")} className="my-4 grid gap-3" data-budget-approve>
        <FormField label="Extra budget (USD), required" error={errors.amount}><TextInput type="number" name="amount" step="0.01" min="0.01" max={dollars(r.amount_usd_micros)} defaultValue={dollars(r.amount_usd_micros)} /></FormField>
        <FormField label="Extra budget lasts until (UTC), required" error={errors.expiry} hint="A UTC date and time, no later than the first day of next month."><TextInput name="expiry" type="datetime-local" step="60" max={new Date(Date.UTC(Number(r.month.slice(0, 4)), Number(r.month.slice(5)), 1)).toISOString().slice(0, 16)} defaultValue={new Date(Date.UTC(Number(r.month.slice(0, 4)), Number(r.month.slice(5)), 1)).toISOString().slice(0, 16)} /></FormField>
        <FormField label="Approval note" optional><TextArea name="note" maxLength={1000} /></FormField>
        <div><Btn kind="secondary" type="submit" disabled={action.busy}>Approve budget request</Btn></div>
      </form>}
      {r.can.decline && <form noValidate onSubmit={(e) => decide(e, "decline")} className="my-4 grid gap-3" data-budget-decline>
        <FormField label="Why you are declining, required" error={errors.reason}><TextArea name="reason" maxLength={1000} /></FormField><div><Btn kind="secondary" type="submit" disabled={action.busy}>Decline budget request</Btn></div>
      </form>}
      <div className="flex flex-wrap gap-3">{r.can.withdraw && <Btn kind="secondary" disabled={action.busy} onClick={() => void action.write(`${base(ws)}/budget-requests/${id}/withdraw`, { revision: r.revision })}>Withdraw budget request</Btn>}
        {r.can.second_look && <Btn kind="secondary" disabled={action.busy} onClick={() => void action.write(`${base(ws)}/budget-requests/${id}/second-look`, { revision: r.revision })}>Ask for a second look</Btn>}</div>
      {r.state === "declined" && r.second_look_unavailable_reason && <Note>{r.second_look_unavailable_reason}</Note>}
    </>}
  </Panel></div>;
}

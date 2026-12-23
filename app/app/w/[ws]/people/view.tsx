"use client";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import { useState } from "react";
import { api, go, Btn, Err, Field, Input, Loading, Note, Pill, Select, Shell, SignInAgain, useAction, useApi, when } from "../../../_ui/kit";
import { EmptyState, Panel } from "../../../_ui/ds";
import type { Me } from "../../../_ui/server";
import type { WsDetail } from "../../../_ui/types";
import { count } from "@/lib/v2/plural.mts";
import { isBlankText } from "@/lib/v2/text-core.mts";

type WsRole = "owner" | "member" | "viewer";
type TeamRole = "lead" | "member";

interface Invite {
  id: string;
  email: string;
  role: string;
  team: { id: string; name: string } | null;
  team_role: TeamRole | null;
  created_at: string;
  expires_at: string;
  accepted_at: string | null;
  created_by: { id: string; name: string };
  /** It can still be accepted. */
  usable: boolean;
}

/** A waiting invite nobody can accept, though it has not expired: the person who made it may not invite any more. */
const inviteStopped = (i: Invite) => !i.accepted_at && !i.usable && Date.parse(i.expires_at) > Date.now();

const ROLE_LABEL: Record<WsRole, string> = { owner: "Owner", member: "Member", viewer: "Viewer" };

// LIM-2472 (stream R): token-only styling in both themes. A text button is 44px tall below 640px (globals.css base).
const H1 = `${PAGE_H1} mb-5`;
const TEXT_DANGER = "ml-auto rounded-(--radius-s) px-2 text-[14px] font-medium text-(--st-declined) hover:bg-(--st-declined-soft)";
const REMOVE_PANEL = "mt-1 w-full rounded-(--radius-s) border border-(--st-declined)/40 bg-(--st-declined-soft) p-3";

/** What removing `m` from a team ends (a workspace owner still sees every team goal), and what stays. */
function teamRemoveWords(team: string, m: { name: string; role: TeamRole }, self: boolean, wsOwner: boolean): string {
  const ends = [!wsOwner && `seeing the goals only ${team}'s members can see`, m.role === "lead" && `deciding on ${team}'s goals`].filter(Boolean);
  const who = self ? "You" : "They";
  return `${self ? `Leave ${team}?` : `Remove ${m.name} from ${team}?`} ${ends.length ? `${who} stop ${ends.join(" and ")}. ` : ""}${self ? "Your" : "Their"} goals, sessions and history stay, and ${who.toLowerCase()} stay in the workspace.`;
}

/** One team: its members and, for a workspace owner or the team's lead, the controls they may use. Only a workspace
 *  owner makes someone a lead, changes a lead's role or removes another lead. Remove asks first, like removing someone
 *  from the workspace (C2 F3). */
function TeamMembers({ ws, team, members, owner, me, onDone }: { ws: string; team: WsDetail["teams"][number]; members: WsDetail["members"]; owner: boolean; me: string; onDone: () => void }) {
  const [user, setUser] = useState("");
  const [role, setRole] = useState<TeamRole>("member");
  const [removing, setRemoving] = useState<string | null>(null);
  const act = useAction();
  const lead = team.my_role === "lead";
  const canManage = owner || lead;
  const outside = members.filter((m) => !team.members.some((x) => x.id === m.id));
  const base = `/api/v2/workspaces/${ws}/teams/${team.id}/members`;
  return (
    <div className="rounded-(--radius-m) border border-(--line) bg-(--bg-raised) p-4" data-team={team.id}>
      <h3 className="mb-2 flex flex-wrap items-center gap-2 text-[15px] font-semibold text-(--text-1)">
        {team.name} {team.my_role && <Pill tone="violet">you: {team.my_role}</Pill>}
      </h3>
      {team.members.length === 0 && <p className="text-[14px] text-(--text-3)">No members yet.</p>}
      <ul className="mb-2 divide-y divide-(--line) text-[15px]">
        {team.members.map((m) => {
          const controls = owner || (lead && m.role !== "lead");
          return (
            <li key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2">
              <span className="min-w-0 basis-[10rem] text-(--text-1) max-sm:basis-full">{m.name}</span>
              {owner ? (
                <span className="w-[132px]">
                  <Select aria-label={`Team role for ${m.name}`} value={m.role} onChange={(e) => void act.run(() => api(base, { body: { user_id: m.id, role: e.target.value } }), onDone)}>
                    <option value="member">Member</option>
                    <option value="lead">Lead</option>
                  </Select>
                </span>
              ) : (
                <Pill>{m.role}</Pill>
              )}
              {(controls || (lead && m.id === me)) && removing !== m.id && (
                <button type="button" className={TEXT_DANGER} onClick={() => setRemoving(m.id)}>
                  Remove
                </button>
              )}
              {removing === m.id && (
                <div className={REMOVE_PANEL} role="group" aria-label={`Remove ${m.name} from ${team.name}`} data-team-remove={m.id}>
                  <p className="mb-2 text-[15px] text-(--text-1)">{teamRemoveWords(team.name, m, m.id === me, members.find((x) => x.id === m.id)?.role === "owner")}</p>
                  <div className="flex flex-wrap gap-2">
                    <Btn
                      kind="danger"
                      disabled={act.busy}
                      onClick={() =>
                        void act.run(() => api(`${base}/${m.id}`, { method: "DELETE" }), () => {
                          setRemoving(null);
                          onDone();
                        })
                      }
                    >
                      {m.id === me ? `Leave ${team.name}` : `Remove ${m.name}`}
                    </Btn>
                    <Btn kind="secondary" onClick={() => setRemoving(null)}>
                      Cancel
                    </Btn>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {canManage && outside.length > 0 && (
        <div className="flex flex-wrap items-end gap-2 border-t border-(--line) pt-3">
          <div className="min-w-[180px] flex-1">
            <Select aria-label="Person" value={user} onChange={(e) => setUser(e.target.value)}>
              <option value="">Add someone</option>
              {outside.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </Select>
          </div>
          <div className="w-[140px]">
            <Select aria-label="Team role" value={owner ? role : "member"} onChange={(e) => setRole(e.target.value as TeamRole)}>
              <option value="member">Member</option>
              {owner && <option value="lead">Lead</option>}
            </Select>
          </div>
          <Btn kind="secondary" disabled={!user || act.busy} onClick={() => void act.run(() => api(base, { body: { user_id: user, role: owner ? role : "member" } }), () => {
                  setUser("");
                  onDone();
                })}>
            Add
          </Btn>
        </div>
      )}
      <Err>{act.error}</Err>
    </div>
  );
}

const SHARE_TIERS = [
  [1, "Work signals"],
  [2, "Derived results"],
  [3, "Model-based goal suggestions"],
  [4, "Deliberate excerpts"],
] as const;

function SharingRestrictions({ me, ws }: { me: Me; ws: string }) {
  const url = `/api/v2/workspaces/${ws}/data-sharing`;
  const settings = useApi<{ blocked: number[]; model_check_blocked: boolean; decision_service: { url: string } | null }>(url);
  const [address, setAddress] = useState<string | null>(null);
  const addressChange = useAction();
  const savedAddress = settings.data?.decision_service?.url ?? "";
  const change = useAction();
  const blockedTiers = settings.data?.blocked;
  // A block is saved at once. A request already on its way to a model can still arrive, but its answer is not used.
  const [sent, setSent] = useState<{ voided_sends: number; voided_until: string | null } | null>(null);
  const save = (body: Record<string, unknown>) => change.run(async () => setSent(await api(url, { method: "PATCH", body })), settings.reload);
  const reauth = change.reauth ?? addressChange.reauth;
  return (
    <Panel title="Sharing restrictions">
      <p className="mb-2 text-[14px] text-(--text-2)">Shared sessions send basic activity metadata by default. Work signals add file paths, branch names, and commit subjects. Blocking an option here turns it off for everyone in this workspace.</p>
      <p className="mb-2 text-[14px] text-(--text-2)">Derived results share compact check summaries with a local Align server. Deliberate excerpts share only the text, readers, purpose, and expiry that a teammate explicitly confirms. Both are off by default.</p>
      {settings.loading && <Loading />}
      <Err>{settings.error}</Err>
      <Err>{change.error}</Err>
      {reauth && (
        <SignInAgain me={me} next={`/app/w/${ws}/people`}>
          {reauth}
        </SignInAgain>
      )}
      {!!sent?.voided_sends && sent.voided_until && (
        <Note>
          Saved. {count(sent.voided_sends, "request")} may already have been sent to a model and can still arrive there until {when(sent.voided_until)}. The answers will not be used.
        </Note>
      )}
      {blockedTiers && SHARE_TIERS.map(([tier, label]) => (
        <label key={tier} className="flex min-h-11 items-center gap-2 text-[14px]">
          <input type="checkbox" name={`restrict-tier-${tier}`} checked={blockedTiers.includes(tier)} disabled={change.busy}
            onChange={(e) => {
              const blocked = e.target.checked;
              void save({ tier, blocked });
            }} />
          Block {label}
        </label>
      ))}
      {settings.data && (
        <label className="flex min-h-11 items-center gap-2 text-[14px]">
          <input type="checkbox" name="restrict-model-check" checked={settings.data.model_check_blocked} disabled={change.busy}
            onChange={(e) => {
              const model_check_blocked = e.target.checked;
              void save({ model_check_blocked });
            }} />
          Block model limit checks
        </label>
      )}
      {settings.data && (
        <form className="mt-3 min-w-0 space-y-2" onSubmit={(event) => {
          event.preventDefault();
          const decision_service_url = address?.trim() || null;
          void addressChange.run(async () => {
            await api(url, { method: "PATCH", body: { decision_service_url } });
            setAddress(null);
          }, settings.reload);
        }}>
          <Field label="Decision service address" hint="Both options are off by default. Goal suggestions use the opening prompt, branch, repository name, and matching goal titles. Limit checks use the final reply and matching goal limits. Leave this blank to clear the address."
            error={addressChange.error}>
            <Input type="url" maxLength={2048} disabled={addressChange.busy} value={address ?? savedAddress} onChange={(event) => {
              setAddress(event.target.value);
              addressChange.setError(null);
            }} />
          </Field>
          <Btn type="submit" disabled={addressChange.busy || address === null || address.trim() === savedAddress}>Save address</Btn>
        </form>
      )}
    </Panel>
  );
}

export default function People({ me, ws }: { me: Me; ws: string }) {
  const d = useApi<WsDetail>(`/api/v2/workspaces/${ws}`);
  const owner = d.data?.role === "owner";
  const invites = useApi<{ invites: Invite[] }>(owner ? `/api/v2/workspaces/${ws}/invites` : null);
  // A role change or a removal can end the invites that person made, so both lists are read again.
  const reloadPeople = () => {
    d.reload();
    invites.reload();
  };
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<WsRole>("member");
  const [inviteTeam, setInviteTeam] = useState("");
  const [inviteTeamRole, setInviteTeamRole] = useState<TeamRole>("member");
  // A viewer can't lead a team (they can change nothing), so Lead isn't offered for one; choosing Viewer with Lead picked
  // sets the team role back to Member and says so once.
  const [leadCleared, setLeadCleared] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [teamName, setTeamName] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const [dropSessions, setDropSessions] = useState(false);
  const act = useAction();
  const handoffPolicy = useAction();
  // Deleting the workspace has its own action, so its "Sign in again" shows next to the card, at the foot of the page.
  const del = useAction();
  const wsName = d.data?.workspace.name ?? "this workspace";
  const membersMaySendHandoffInvites =
    d.data?.members_may_send_handoff_invites ?? d.data?.workspace.members_may_send_handoff_invites ?? false;
  const teamsOf = (userId: string) => d.data?.teams.filter((t) => t.members.some((m) => m.id === userId)) ?? [];

  return (
    <Shell me={me} ws={ws} tab="People">
      <h1 className={H1}>People</h1>
      {/* Role changes, removing someone (the remove panel stays open) and owner invites need a sign-in from the last 15
          minutes. */}
      {act.reauth && (
        <SignInAgain me={me} next={`/app/w/${ws}/people`}>
          {act.reauth}
        </SignInAgain>
      )}
      {d.loading && <Loading />}
      <Err>{d.error}</Err>
      {d.data && (
        <div className="flex flex-col gap-4">
          {owner && <SharingRestrictions me={me} ws={ws} />}
          {owner && (
            <Panel title="Inviting people from outside">
              <p className="mb-2 text-[14px] text-(--text-2)">
                Only owners can invite people who are not in this workspace. If you let members do it too, the people they invite with <code>align ask</code> can create an account and join this workspace as members. Members can always send requests to people already here.
              </p>
              <label className="flex min-h-[44px] items-center gap-2 text-[14px] text-(--text-1)">
                <input
                  type="checkbox"
                  name="members-may-send-handoff-invites"
                  className="size-4 shrink-0 accent-(--accent-text)"
                  checked={membersMaySendHandoffInvites}
                  disabled={handoffPolicy.busy}
                  onChange={(e) => {
                    const next = e.target.checked;
                    void handoffPolicy.run(
                      () => api(`/api/v2/workspaces/${ws}`, { method: "PATCH", body: { members_may_send_handoff_invites: next } }),
                      d.reload,
                    );
                  }}
                />
                <span>Members may invite people from outside</span>
              </label>
              {handoffPolicy.reauth && (
                <SignInAgain me={me} next={`/app/w/${ws}/people`}>
                  {handoffPolicy.reauth}
                </SignInAgain>
              )}
              <Err>{handoffPolicy.error}</Err>
            </Panel>
          )}
          <Panel
            title="Members"
            actions={
              <Btn
                kind="danger"
                disabled={act.busy}
                onClick={() => {
                  if (window.confirm(`Leave ${wsName}? You lose access to it. Your goals, sessions and history stay.`)) {
                    void act.run(() => api(`/api/v2/workspaces/${ws}/members/${me.id}`, { method: "DELETE" }), () => go("/app"));
                  }
                }}
              >
                Leave workspace
              </Btn>
            }
          >
            <ul className="divide-y divide-(--line)">
              {d.data.members.map((m) => (
                <li key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5 text-[15px] first:pt-0">
                  <span className="flex min-w-0 basis-[16rem] flex-col max-sm:basis-full">
                    <span className="font-medium text-(--text-1)">
                      {m.name}
                      {m.id === me.id && <span className="font-normal text-(--text-3)"> (you)</span>}
                    </span>
                    <span className="text-[14px] text-(--text-3)">{m.email}</span>
                  </span>
                  {owner ? (
                    <span className="w-[132px]">
                      <Select aria-label={`Role for ${m.name}`} value={m.role} onChange={(e) => void act.run(() => api(`/api/v2/workspaces/${ws}/members/${m.id}`, { body: { role: e.target.value } }), reloadPeople)}>
                        {(Object.keys(ROLE_LABEL) as WsRole[]).map((r) => (
                          <option key={r} value={r}>
                            {ROLE_LABEL[r]}
                          </option>
                        ))}
                      </Select>
                    </span>
                  ) : (
                    <Pill>{m.role}</Pill>
                  )}
                  {teamsOf(m.id).map((t) => (
                    <Pill key={t.id} tone="violet">
                      {t.name}
                    </Pill>
                  ))}
                  {owner && m.id !== me.id && removing !== m.id && (
                    <button
                      type="button"
                      className={TEXT_DANGER}
                      onClick={() => {
                        setRemoving(m.id);
                        setDropSessions(false);
                      }}
                    >
                      Remove
                    </button>
                  )}
                  {removing === m.id && (
                    <div className={REMOVE_PANEL} role="group" aria-label={`Remove ${m.name}`}>
                      <p className="mb-2 text-[15px] text-(--text-1)">
                        Remove {m.name} from {wsName}? Their team places, device access and connected apps for this workspace end{m.role === "owner" ? ", and invites and CI reading credentials they created stop working" : ""}. Their goals, sessions and history stay, under their name for 30 days and then as &quot;Former member&quot;.
                      </p>
                      <label className="mb-3 flex min-h-[44px] items-center gap-2 text-[15px] text-(--text-1)">
                        <input type="checkbox" className="size-4 shrink-0 accent-(--accent-text)" checked={dropSessions} onChange={(e) => setDropSessions(e.target.checked)} />
                        Also delete their shared sessions in this workspace now
                      </label>
                      <div className="flex flex-wrap gap-2">
                        <Btn
                          kind="danger"
                          disabled={act.busy}
                          onClick={() =>
                            void act.run(() => api(`/api/v2/workspaces/${ws}/members/${m.id}${dropSessions ? "?delete_sessions=1" : ""}`, { method: "DELETE" }), () => {
                              setRemoving(null);
                              reloadPeople();
                            })
                          }
                        >
                          Remove {m.name}
                        </Btn>
                        <Btn kind="secondary" onClick={() => setRemoving(null)}>
                          Cancel
                        </Btn>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            <Err>{act.error}</Err>
          </Panel>
          {owner && (
            <Panel title="Invite someone">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void act.run(async () => {
                    const body = { email, role, team_id: inviteTeam || null, team_role: inviteTeam ? inviteTeamRole : null };
                    const r = await api<{ path: string }>(`/api/v2/workspaces/${ws}/invites`, { body });
                    setLink(`${window.location.origin}${r.path}`);
                    setCopiedLink(false);
                    setEmail("");
                    invites.reload();
                  });
                }}
              >
                <div className="grid gap-3 sm:grid-cols-[1fr_180px]">
                  <Field label="Email">
                    <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
                  </Field>
                  <Field label="Role">
                    <Select
                      value={role}
                      onChange={(e) => {
                        const next = e.target.value as WsRole;
                        setRole(next);
                        // Cleared even with no team picked yet, so Lead can't come back hidden once a team is chosen.
                        const clear = next === "viewer" && inviteTeamRole === "lead";
                        if (clear) setInviteTeamRole("member");
                        setLeadCleared(clear);
                      }}
                    >
                      <option value="member">Member</option>
                      <option value="viewer">Viewer (read only)</option>
                      <option value="owner">Owner</option>
                    </Select>
                  </Field>
                </div>
                {d.data.teams.length > 0 && (
                  <div className="grid gap-3 sm:grid-cols-[1fr_180px]">
                    <Field label="Team (optional)">
                      <Select value={inviteTeam} onChange={(e) => setInviteTeam(e.target.value)}>
                        <option value="">No team</option>
                        {d.data.teams.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    {/* A team role only means something with a team (U12). */}
                    {inviteTeam && (
                      <Field label="Team role">
                        <Select
                          value={inviteTeamRole}
                          onChange={(e) => {
                            setInviteTeamRole(e.target.value as TeamRole);
                            setLeadCleared(false);
                          }}
                        >
                          <option value="member">Member</option>
                          {role !== "viewer" && <option value="lead">Lead</option>}
                        </Select>
                      </Field>
                    )}
                    {inviteTeam && leadCleared && (
                      <p className="text-[13px] text-(--text-2) sm:col-span-2" data-lead-cleared>
                        A viewer can&apos;t lead a team, so the team role is now Member.
                      </p>
                    )}
                  </div>
                )}
                <Btn type="submit" disabled={act.busy}>
                  Create invite link
                </Btn>
              </form>
              {link && (
                <div className="my-2 flex flex-wrap items-center justify-between gap-2 rounded-(--radius-s) border border-(--line) bg-(--bg-inset) px-3 py-2 text-[14px] text-(--text-2)">
                  <p className="min-w-0 flex-1">
                    Send this link to them yourself. It works once, for that email address, for 7 days:{" "}
                    <code className="break-all font-mono text-(--text-1)">{link}</code>
                  </p>
                  <Btn
                    kind="secondary"
                    onClick={() => {
                      void navigator.clipboard?.writeText(link).catch(() => undefined);
                      setCopiedLink(true);
                    }}
                  >
                    {copiedLink ? "Copied" : "Copy link"}
                  </Btn>
                </div>
              )}
              {invites.data?.invites.some(inviteStopped) && (
                <p className="mt-4 text-[14px] text-(--text-2)">
                  An invite marked &ldquo;no longer works&rdquo; was made by someone who can&apos;t invite people to this workspace now. Withdraw it and create a new one if the person should still join.
                </p>
              )}
              {invites.data && invites.data.invites.length > 0 && (
                <ul aria-label="Invites" className="mt-4 divide-y divide-(--line) border-t border-(--line) text-[14px] text-(--text-2)">
                  {/* LIM-2472 defect 1: the row wraps (the email takes a whole line on a phone), so nothing is squeezed to a
                      letter per line at 320. */}
                  {invites.data.invites.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5">
                      <span className="min-w-0 basis-[14rem] text-[15px] text-(--text-1) max-sm:basis-full">{i.email}</span>{" "}
                      <span className="flex flex-wrap items-center gap-1.5">
                        <Pill>{i.role}</Pill>
                        {i.team && (
                          <Pill tone="violet">
                            {i.team.name}
                            {i.team_role === "lead" ? " (lead)" : ""}
                          </Pill>
                        )}
                      </span>{" "}
                      <span className="text-(--text-3)">{i.accepted_at ? `joined ${when(i.accepted_at)}` : inviteStopped(i) ? "no longer works" : `expires ${when(i.expires_at)}`}</span>{" "}
                      <span className="text-(--text-3)">made by {i.created_by.id === me.id ? "you" : i.created_by.name}</span>
                      {!i.accepted_at && (
                        <button type="button" className={TEXT_DANGER} onClick={() => void act.run(() => api(`/api/v2/workspaces/${ws}/invites/${i.id}`, { method: "DELETE" }), invites.reload)}>
                          Withdraw
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          )}
          <Panel title="Teams">
            {d.data.teams.length === 0 && <EmptyState title="No teams yet." body={owner ? "Teams group people; members can bind their sessions to the team's goals." : undefined} />}
            <div className="flex flex-col gap-3">
              {d.data.teams.map((t) => (
                <TeamMembers key={t.id} ws={ws} team={t} members={d.data!.members} owner={owner} me={me.id} onDone={d.reload} />
              ))}
            </div>
            {owner && (
              <form
                className="mt-4 flex flex-wrap items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act.run(() => api(`/api/v2/workspaces/${ws}/teams`, { body: { name: teamName } }), () => {
                    setTeamName("");
                    d.reload();
                  });
                }}
              >
                <div className="min-w-[200px] flex-1">
                  <Field label="New team">
                    <Input value={teamName} onChange={(e) => setTeamName(e.target.value)} maxLength={100} required />
                  </Field>
                </div>
                <div className="mb-3">
                  <Btn type="submit" kind="secondary" disabled={act.busy || isBlankText(teamName)}>
                    Create team
                  </Btn>
                </div>
              </form>
            )}
          </Panel>
          {owner && del.reauth && (
            <SignInAgain me={me} next={`/app/w/${ws}/people`}>
              {del.reauth}
            </SignInAgain>
          )}
          {owner && (
            <Panel title="Delete this workspace">
              <p className="mb-3 text-[15px] text-(--text-2)">
                Deleting {wsName} closes it for everyone at once: members lose access, devices stop syncing it and connected apps are disconnected. Owners can restore it from Your workspaces for 30 days (connected apps stay disconnected and must connect again); after that everything in it is erased.
              </p>
              <Btn
                kind="danger"
                disabled={del.busy}
                onClick={() => {
                  if (window.confirm(`Delete ${wsName}? Everyone loses access now. Owners can restore it for 30 days, then it is erased.`)) {
                    void del.run(() => api(`/api/v2/workspaces/${ws}`, { method: "DELETE" }), () => go("/app"));
                  }
                }}
              >
                Delete workspace
              </Btn>
              <Err>{del.error}</Err>
            </Panel>
          )}
        </div>
      )}
    </Shell>
  );
}

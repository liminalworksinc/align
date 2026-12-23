"use client";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { api, ApiError, Btn, Err, Loading, Note, Pill, Select, Shell, SignInAgain, useAction, useApi, when, type WsSummary } from "../_ui/kit";
import { Panel } from "../_ui/ds";
import type { Me } from "../_ui/server";
import { loginLine } from "@/lib/paste-lines";

interface Device {
  id: string;
  name: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  revoked_reason: string | null;
  workspaces: { id: string; name: string }[];
  /** What its person turned on for it. Null for a revoked device. */
  sharing: Record<Choice, { available: boolean; enabled: boolean }> | null;
}

/** Kinds of sharing above metadata that are chosen per device. Only a person can turn one on, here (LIM-2529). */
type Choice = "results" | "excerpts";
const SHARING: { choice: Choice; label: string; what: string }[] = [
  { choice: "results", label: "Derived findings", what: "Align receives which limit a turn may have conflicted with, the kind of evidence and a keyed digest. Never the words." },
  { choice: "excerpts", label: "Excerpts", what: "Allows excerpts. You still preview and confirm each passage and its readers on that computer." },
];

/** A device as `align login` names it: `dv_…` and the last 6 characters of its id, so two devices of one name are told
 *  apart (E2E cycle 5). */
const tag = (id: string) => `dv_…${id.slice(-6)}`;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Live devices first, each group by name (case-insensitive, then id), as the invite page lists them (Y4, Z1): an order
 *  by when they were paired or last seen would put the same devices in another order there. */
const byName = (a: Device, b: Device) => Number(!!a.revoked_at) - Number(!!b.revoked_at) || cmp(a.name.toLowerCase(), b.name.toLowerCase()) || cmp(a.id, b.id);

export default function Devices({ me }: { me: Me }) {
  const list = useApi<{ devices: Device[] }>("/api/v2/devices");
  const mine = useApi<{ workspaces: WsSummary[] }>("/api/v2/workspaces");
  const act = useAction();
  const [pick, setPick] = useState<Record<string, string>>({});
  const [revoking, setRevoking] = useState<string | null>(null);
  /** Give a device a workspace. A device that is no longer the person's (signed out in another tab, say), a workspace
   *  they left or deleted (404, W1), or one the device was given in another tab (409 already_granted, W2) reads both
   *  lists again, so the row shows what is true now (revoked, or with the workspace and not offering it), as the invite
   *  page does; the server's message says what happened. */
  const share = (deviceId: string, choice: Choice, enabled: boolean) =>
    act.run(() => api(`/api/v2/devices/${deviceId}/data-sharing`, { method: "PUT", body: { choice, enabled } }), list.reload);
  // The link `align data-sharing ... on` prints names the device and the choice.
  const asked = useSearchParams();
  const askedFor = (id: string, choice: Choice) => asked.get("device") === id && asked.get("share") === choice;
  const back = asked.toString();
  const give = (deviceId: string, wsId: string) =>
    act.run(async () => {
      try {
        await api(`/api/v2/devices/${deviceId}/workspaces`, { body: { workspace_id: wsId } });
      } catch (e) {
        if (e instanceof ApiError && (e.status === 404 || e.status === 409)) {
          list.reload();
          mine.reload();
        }
        throw e;
      }
    }, list.reload);
  if (act.reauth) {
    return (
      <Shell me={me} tab="Your computers">
        <SignInAgain me={me} next={back ? `/app/devices?${back}` : "/app/devices"}>
          {act.reauth}
        </SignInAgain>
      </Shell>
    );
  }
  return (
    <Shell me={me} tab="Your computers">
      <h1 className={`${PAGE_H1} mb-5`}>Your devices</h1>
      <Panel className="mb-4">
        {list.loading && <Loading />}
        <Err>{list.error ?? act.error}</Err>
        {list.data?.devices.length === 0 && (
          <Note>
            No devices yet. To connect one, run <code className="rounded-[6px] bg-(--bg-inset) px-1.5 py-0.5 font-mono text-[13px] text-(--text-1) [overflow-wrap:anywhere]">{loginLine(window.location.origin) ?? "align login"}</code> in a terminal on it.
          </Note>
        )}
        <ul className="divide-y divide-(--line)">
          {[...(list.data?.devices ?? [])].sort(byName).map((d) => {
            // Workspaces I am a member of that this device does not reach: one can be given to it here, as when
            // accepting an invite with the device ticked (ADR 0003 section 6).
            const missing = d.revoked_at ? [] : (mine.data?.workspaces ?? []).filter((w) => !d.workspaces.some((x) => x.id === w.id));
            // The workspace the list shows: the one picked while it is still missing, else the first (C6-3: once given,
            // a picked workspace leaves the list, so the button never sends one the list doesn't show).
            const chosen = missing.find((w) => w.id === pick[d.id])?.id ?? missing[0]?.id ?? "";
            return (
              <li key={d.id} data-device={d.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="overflow-hidden text-[16px] text-(--text-1) [overflow-wrap:anywhere]">
                    {d.name} {d.revoked_at ? <Pill tone="red">revoked</Pill> : <Pill tone="green">active</Pill>}
                  </p>
                  <p className="text-[14px] text-(--text-3) [overflow-wrap:anywhere]">
                    <span className="font-mono">{tag(d.id)}</span>. Connected {when(d.created_at)}
                    {d.last_seen_at ? `, last seen ${when(d.last_seen_at)}` : ""}
                    {d.workspaces.length ? `. Workspaces: ${d.workspaces.map((w) => w.name).join(", ")}` : ""}
                  </p>
                  {missing.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <div className="min-w-[12rem]">
                        <Select aria-label={`Workspace to give ${d.name}`} value={chosen} onChange={(e) => setPick((p) => ({ ...p, [d.id]: e.target.value }))}>
                          {missing.map((w) => (
                            <option key={w.id} value={w.id}>
                              {w.name}
                            </option>
                          ))}
                        </Select>
                      </div>
                      <Btn
                        kind="secondary"
                        disabled={act.busy || !chosen}
                        onClick={() => void give(d.id, chosen)}
                      >
                        Give this device the workspace
                      </Btn>
                    </div>
                  )}
                  {SHARING.filter(({ choice }) => d.sharing && (d.sharing[choice].available || d.sharing[choice].enabled)).map(({ choice, label, what }) => {
                    const on = d.sharing![choice].enabled;
                    return (
                      <div key={choice} data-sharing-choice={choice} className={`mt-2 rounded-(--radius-s) border p-3 ${askedFor(d.id, choice) && !on ? "border-(--accent-text)" : "border-(--line)"}`}>
                        <p className="text-[14px] text-(--text-1)">{label}: {on ? "on" : "off"}</p>
                        <p className="mb-2 text-[14px] text-(--text-2)">{what}</p>
                        <Btn kind="secondary" disabled={act.busy} aria-label={`Turn ${label.toLowerCase()} ${on ? "off" : "on"} for ${d.name}`} onClick={() => void share(d.id, choice, !on)}>
                          Turn {on ? "off" : "on"}
                        </Btn>
                      </div>
                    );
                  })}
                  {!d.revoked_at && d.sharing && SHARING.some(({ choice }) => askedFor(d.id, choice) && !d.sharing![choice].available) && (
                    <Note>This Align server has not switched that kind of sharing on, so it can&apos;t be turned on here. Metadata is still shared.</Note>
                  )}
                </div>
                {!d.revoked_at && revoking !== d.id && (
                  <Btn kind="danger" disabled={act.busy} onClick={() => setRevoking(d.id)}>
                    Revoke
                  </Btn>
                )}
                {!d.revoked_at && revoking === d.id && (
                  <div
                    role="group"
                    aria-label={`Revoke ${d.name}`}
                    className="mt-1 w-full rounded-(--radius-s) border border-(--st-declined)/40 bg-(--st-declined-soft) p-3"
                  >
                    <p className="mb-2 text-[14px] text-(--text-1)">
                      Revoke {d.name}? This device will stop syncing workspaces and need <code className="font-mono text-[13px]">align login</code> to reconnect.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Btn
                        kind="danger"
                        disabled={act.busy}
                        onClick={() =>
                          void act.run(
                            () => api(`/api/v2/devices/${d.id}`, { method: "DELETE" }),
                            () => {
                              setRevoking(null);
                              list.reload();
                            },
                          )
                        }
                      >
                        Confirm revoke
                      </Btn>
                      <Btn kind="secondary" disabled={act.busy} onClick={() => setRevoking(null)}>
                        Cancel
                      </Btn>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {list.data?.devices.some((d) => !d.revoked_at) && (
          <Note>A device reaches only the workspaces it was given. Giving one a workspace here needs a sign-in from the last 15 minutes; the device picks it up at its next sync.</Note>
        )}
      </Panel>
    </Shell>
  );
}

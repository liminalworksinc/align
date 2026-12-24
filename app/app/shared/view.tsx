"use client";
import { useEffect, useState } from "react";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import { api, Btn, Err, Loading, Note, Pill, Shell, SignInAgain, useAction, useApi, when } from "../_ui/kit";
import { Panel } from "../_ui/ds";
import { linkFirebaseGoogle, preloadFirebase, type FirebaseWeb } from "../_ui/firebase";
import type { Me } from "../_ui/server";
import type { SharedPerson } from "@/lib/v2/firebase-share";

interface View {
  linked: boolean;
  allowed: string[];
  workspaces: { id: string; name: string; shared: boolean }[];
  sent_at: string | null;
  problem: string | null;
  people: SharedPerson[];
}

const AGENTS: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity", cursor: "Cursor", "gemini-cli": "Gemini CLI", opencode: "OpenCode" };
const GOAL_TONE = { active: "violet", achieved: "green", dropped: "neutral" } as const;
const SESSION_WORD = { shared: "open", suspended: "paused", stopped: "ended" } as const;
const H3 = "mb-1 mt-3 text-[14px] font-medium text-(--text-2)";
const ROW = "flex flex-wrap items-center gap-x-3 gap-y-1 py-2";
const ROW_NAME = "min-w-0 flex-1 basis-[14rem] text-[15px] text-(--text-1) [overflow-wrap:anywhere]";
const DETAIL = "text-[14px] text-(--text-3) [overflow-wrap:anywhere]";

function Person({ p }: { p: SharedPerson }) {
  return (
    <Panel title={p.me ? `${p.name} (you)` : p.name}>
      <p className={DETAIL}>
        {p.email} · updated {when(p.updated_at)}
      </p>
      {!p.copy && <Note>These records could not be read. A newer version of Align may have written them.</Note>}
      {p.copy?.workspaces.map((w) => (
        <section key={w.id} className="mt-4">
          <h2 className="text-[16px] font-semibold text-(--text-1) [overflow-wrap:anywhere]">{w.name}</h2>
          <h3 className={H3}>Goals</h3>
          {w.goals.length === 0 && <p className={DETAIL}>No goals to show. Private goals are never shared.</p>}
          <ul className="divide-y divide-(--line)">
            {w.goals.map((g) => (
              <li key={g.id} className={ROW}>
                <span className={ROW_NAME}>
                  {g.title}
                  {g.measures.map((m, i) => (
                    <span key={i} className={`block ${DETAIL}`}>
                      {m.text}
                      {m.target ? `: ${m.target}` : ""}
                    </span>
                  ))}
                </span>
                {g.target_share !== null && <span className={DETAIL}>{g.target_share}% target share</span>}
                <Pill tone={GOAL_TONE[g.status]}>{g.status}</Pill>
              </li>
            ))}
          </ul>
          <h3 className={H3}>Sessions, last 30 days</h3>
          {w.sessions.length === 0 && <p className={DETAIL}>No shared sessions.</p>}
          <ul className="divide-y divide-(--line)">
            {w.sessions.map((s, i) => (
              <li key={i} className={ROW}>
                <span className={ROW_NAME}>
                  {s.title || "Untitled session"}
                  <span className={`block ${DETAIL}`}>
                    {[AGENTS[s.agent] ?? s.agent, s.repo, s.goal && `working toward ${s.goal}`].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <span className={DETAIL}>{when(s.updated_at)}</span>
                <Pill>{SESSION_WORD[s.state]}</Pill>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </Panel>
  );
}

// Goals and sessions shared through the operator's Firebase project (docs/v2/FIREBASE.md). A person turns each workspace
// on here; everyone on the server's list sees everyone's shared records. Edits stay in each person's own Align.
export default function Shared({ me, firebase }: { me: Me; firebase: FirebaseWeb }) {
  const view = useApi<View>("/api/v2/firebase-share");
  const act = useAction();
  const [reauth, setReauth] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  useEffect(preloadFirebase, []);
  const google = async () => {
    setLinking(true);
    act.setError(null);
    const r = await linkFirebaseGoogle(firebase);
    if (r.reauth) setReauth(r.reauth);
    if (r.error) act.setError(r.error);
    if (r.ok) view.reload();
    setLinking(false);
  };
  const d = view.data;
  const others = d?.allowed.filter((e) => !d.people.some((p) => p.me && p.email === e)) ?? [];
  return (
    <Shell me={{ ...me, passkeyPrompt: false }}>
      <h1 className={`${PAGE_H1} mb-5`}>Shared records</h1>
      {reauth && (
        <SignInAgain me={me} next="/app/shared">
          {reauth}
        </SignInAgain>
      )}
      <div className="flex flex-col gap-4">
        <Panel title="What you share">
          {view.loading && !d && <Loading />}
          <Err>{view.error}</Err>
          {d && !d.linked && (
            <>
              <p className="mb-3 text-[15px] text-(--text-2)">Link Google first. Your records are stored in your team&apos;s Firebase project under that Google account.</p>
              <Btn disabled={linking} onClick={() => void google()}>
                Link Google
              </Btn>
            </>
          )}
          {d?.linked && (
            <>
              <p className="mb-3 text-[15px] text-(--text-2)">
                Turn on a workspace to share your own goals that aren&apos;t private, with their measures, and your shared sessions&apos; titles, agents, repository names, goals and times. Prompts, replies and
                files are never sent. {others.length ? `These people can see it: ${others.join(", ")}.` : ""}
              </p>
              {d.workspaces.length === 0 && <p className={DETAIL}>You have no workspaces yet.</p>}
              {d.workspaces.map((w) => (
                <label key={w.id} className="flex min-h-[44px] items-center gap-2 text-[15px] text-(--text-1)">
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 accent-(--accent-text)"
                    name={w.id}
                    checked={w.shared}
                    disabled={act.busy}
                    onChange={(e) => void act.run(() => api("/api/v2/firebase-share", { method: "PUT", body: { workspace_id: w.id, shared: e.target.checked } }), view.reload)}
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{w.name}</span>
                </label>
              ))}
              {d.sent_at && !d.problem && <p className={DETAIL}>Last sent {when(d.sent_at)}. Changes are sent within about a minute.</p>}
              {d.problem && (
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  <Err>{d.problem}</Err>
                  <Btn kind="secondary" disabled={linking} onClick={() => void google()}>
                    Continue with Google
                  </Btn>
                </div>
              )}
            </>
          )}
          <Err>{act.error}</Err>
        </Panel>
        {d?.linked && d.people.length === 0 && !d.problem && <Note>Nobody has shared anything yet.</Note>}
        {d?.people.map((p) => (
          <Person key={p.email} p={p} />
        ))}
      </div>
    </Shell>
  );
}

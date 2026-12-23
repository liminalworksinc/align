"use client";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import { useState } from "react";
import { api, Btn, Err, Field, Input, Pill, Shell, SignInAgain, useAction, useApi, when } from "../../../_ui/kit";
import { EmptyState, EvidenceLabel, Panel } from "../../../_ui/ds";
import type { Me } from "../../../_ui/server";
import { agentInstallLine, harnessSetupSnippets } from "@/lib/paste-lines";

// The Apps tab (LIM-2472 workstream S, item 3): AI apps connected to this workspace through Align's OAuth server, as
// self-contained panels: how to connect one, what Align can and can't tell about an app, and the connections. A
// person sees and disconnects their own connections; a workspace owner sees and disconnects everyone's. The Claude Code
// and Codex lines are built from the URL alone by lib/paste-lines.ts, which quotes it and shows no line for a URL Align
// could not have made; no workspace or company name goes into them. The table keeps its column names and cell labels
// (test-v2 reads them): Last connected is not a read; only Last read the goals is a receipt.

const BTN =
  "inline-flex min-h-[36px] max-sm:min-h-[44px] items-center justify-center whitespace-nowrap rounded-(--radius-s) border px-3 text-[14px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus) disabled:opacity-60";
const CODE = "min-w-0 flex-1 rounded-(--radius-s) border border-(--line) bg-(--bg-inset) px-2.5 py-1.5 font-mono text-[13px] text-(--text-1) [overflow-wrap:anywhere]";

function CopyRow({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <code className={CODE}>{text}</code>
      <button
        type="button"
        aria-label={`Copy ${label}`}
        className={`${BTN} border-(--edge) bg-(--bg-raised) text-(--text-1) hover:bg-(--bg-overlay)`}
        onClick={() => {
          void navigator.clipboard?.writeText(text).catch(() => undefined);
          setCopied(true);
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/** One terminal line with its own Copy button, or the reason there is none. */
function PasteLine({ label, line }: { label: string; line: string | null }) {
  return (
    <div className="flex flex-col gap-1.5" data-paste-line={label}>
      <p className="text-[14px] font-medium text-(--text-1)">{label}</p>
      {line === null ? <p className="text-[14px] text-(--text-2)">This server&apos;s address can&apos;t be turned into a command. Copy the URL instead.</p> : <CopyRow text={line} label={`the ${label} command`} />}
    </div>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[28px_minmax(0,1fr)] gap-x-3 border-t border-(--line) py-3 first:border-t-0 first:pt-0">
      <span aria-hidden="true" className="mt-0.5 flex h-6 w-6 items-center justify-center rounded-full border border-(--edge) font-mono text-[12px] text-(--text-2)">
        {n}
      </span>
      <div className="flex min-w-0 flex-col gap-2">
        <p className="text-[14px] font-semibold text-(--text-1)">{title}</p>
        {children}
      </div>
    </li>
  );
}

interface App {
  id: string;
  name: string;
  redirect_host: string;
  user: { id: string; name: string };
  approved_at: string;
  /** The last MCP request from the app (initialize and tools/list included): it connected. Not a read. */
  last_used_at: string | null;
  /** The last tool call that returned goals to the app: the only read Align observes. */
  last_read_at: string | null;
  /** "goals:read", plus "changes:evidence" when the person let it add evidence links. */
  scopes: string[];
}

function ReadingCredentials({ ws, me }: { ws: string; me: Me }) {
  const path = `/api/v2/workspaces/${ws}/reading-credentials`;
  const list = useApi<{ credentials: { id: string; label: string; created_at: string; created_by: { id: string; name: string }; active: boolean }[] }>(path);
  const act = useAction();
  const [label, setLabel] = useState("");
  const [secret, setSecret] = useState<{ id: string; value: string } | null>(null);
  return (
    <Panel title="Keys for builds">
      <p className="mb-2 text-[14px] text-(--text-2)">A key lets a build job (CI) record the latest value of a measure whose value comes from CI. It works while the person who made it is an owner here. If they leave or change role, the job&apos;s values are refused until an owner makes a new key.</p>
      <form onSubmit={(e) => {
        e.preventDefault();
        if (act.busy) return;
        void act.run(async () => {
          const credential = await api<{ id: string; secret: string }>(path, { body: { label } });
          setSecret({ id: credential.id, value: credential.secret });
          setLabel("");
        }, list.reload);
      }}>
        <Field label="Name of the job">
          <Input value={label} maxLength={80} required onChange={(e) => setLabel(e.target.value)} />
        </Field>
        <Btn type="submit" disabled={act.busy}>Create a key</Btn>
      </form>
      {act.reauth && <SignInAgain me={me} next={`/app/w/${ws}/apps`}>{act.reauth}</SignInAgain>}
      <Err>{act.error ?? list.error}</Err>
      {secret && (
        <div className="mt-3 space-y-1">
          <p className="text-[14px]">Copy this into your CI secret store. Align shows it once.</p>
          <CopyRow text={secret.value} label="the key" />
          <Btn kind="secondary" onClick={() => setSecret(null)}>Hide the key</Btn>
        </div>
      )}
      <ul className="mt-3 space-y-2">
        {list.data?.credentials.map((credential) => (
          <li key={credential.id} className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="[overflow-wrap:anywhere]">{credential.label}</span>
            <span className="text-[14px] text-(--text-2) [overflow-wrap:anywhere]">
              made by {credential.created_by.id === me.id ? "you" : credential.created_by.name}
              {!credential.active && ". No longer works: they are not an owner now, so this job's values are refused. Create a new one."}
            </span>
            <Btn kind="secondary" disabled={act.busy} onClick={() => void act.run(
              () => api(`${path}/${credential.id}`, { method: "DELETE" }),
              () => {
                if (secret?.id === credential.id) setSecret(null);
                list.reload();
              },
            )}>Revoke</Btn>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

export default function AppsPage({ me, ws }: { me: Me; ws: string }) {
  const apps = useApi<{ url: string; apps: App[] }>(`/api/v2/workspaces/${ws}/apps`);
  const detail = useApi<{ role: "owner" | "member" | "viewer"; me: string }>(`/api/v2/workspaces/${ws}`);
  const act = useAction();
  const role = detail.data?.role;
  const list = apps.data?.apps ?? [];
  const read = list.filter((a) => a.last_read_at).length;

  const disconnect = (a: App) => act.run(() => api(`/api/v2/workspaces/${ws}/apps/${a.id}`, { method: "DELETE" }), apps.reload);

  return (
    <Shell me={me} ws={ws} tab="Apps">
      <div data-surface="apps" className="flex min-w-0 flex-col gap-4">
        <div>
          <h1 className={`${PAGE_H1} mb-1`}>Apps</h1>
          <p className="max-w-prose text-[15px] text-(--text-2)">
            The AI apps connected to this workspace through Align&apos;s MCP server, each reading as the person who connected it. They can read; they can&apos;t change anything.
          </p>
        </div>

        {/* The steps are long and the two notes short: the notes share one column beside them. */}
        <div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          {/* Stable anchor: Home and first run in both concepts link to /app/w/<ws>/apps#connect. */}
          <div id="connect" className="min-w-0 scroll-mt-4">
            <Panel eyebrow="Set up" title="Connect an AI app">
            {!apps.data || !role ? (
              <p className="text-[14px] text-(--text-2)">{apps.error ?? (detail.error ? "Couldn't read your role in this workspace just now. Reload to try again." : "Loading…")}</p>
            ) : role === "viewer" ? (
              <p className="text-[15px] text-(--text-1)">Viewers can&apos;t connect apps to this workspace. A member or an owner can.</p>
            ) : (
              <ol className="flex flex-col">
                <Step n={1} title="Add Align's MCP server to your AI app">
                  <p className="text-[14px] text-(--text-2)">It sends you to Align to sign in and choose this workspace.</p>
                  <CopyRow text={apps.data.url} label="the MCP server URL" />
                </Step>
                <Step n={2} title="Or add it from a terminal">
                  <p className="text-[14px] text-(--text-2)">Paste into a sh, bash or zsh terminal:</p>
                  {harnessSetupSnippets(apps.data.url).map((snippet) => (
                    <PasteLine key={snippet.id} label={snippet.label} line={snippet.line} />
                  ))}
                  <p className="text-[13px] text-(--text-3)">If the terminal says a command was not found, that app&apos;s terminal command is not installed on this computer. Install it, then paste the line again.</p>
                  <p className="text-[13px] text-(--text-3)">
                    In Gemini CLI, run <code className="font-mono text-[12.5px]">/mcp auth align</code> once after adding the server. Antigravity, Cursor, and OpenCode use <code className="font-mono text-[12.5px]">align install</code> from step 5 to register local hooks/plugins and MCP.
                  </p>
                </Step>
                {/* What the approval page asks and what success looks like, said before it happens (first-time tester
                    reports: a tester couldn't tell whether the connection worked). */}
                <Step n={3} title="Approve it in Align">
                  <p className="text-[14px] text-(--text-2)" data-connect-approve>
                    Your app opens Align&apos;s page &ldquo;Connect &lt;app&gt; to Align&rdquo; in your browser. Sign in if it asks, choose this workspace and press <strong>Allow access</strong> (Claude Code also asks to add evidence links; an app that only reads shows <strong>Allow read-only access</strong>). The app is then listed under Connections below.
                  </p>
                </Step>
                <Step n={4} title="Check that it worked">
                  <p className="text-[14px] text-(--text-2)" data-connect-check>
                    In Claude Code, ask: <code className="font-mono text-[13px]">Use align to list my goals.</code> Once Align has served them, the connection below shows <strong>Last read the goals</strong> with a time, labelled Receipt. If it still says &ldquo;Not seen yet&rdquo; or the app says Align needs signing in, run <code className="font-mono text-[13px]">claude mcp login align</code> again.
                  </p>
                  {agentInstallLine(apps.data.url) === null && (
                    <p className="mt-2 text-[14px] text-(--text-2)">
                      For goal context inside Claude Code and Codex sessions, install the align CLI (<code className="font-mono text-[13px]">align login</code>, <code className="font-mono text-[13px]">align install</code>).
                    </p>
                  )}
                </Step>
                {/* Only once AGENT_RELEASE names a published release (lib/paste-lines.ts). */}
                {agentInstallLine(apps.data.url) !== null && (
                  <Step n={5} title="For goal context, stop controls, and local spend across your coding apps, install the align CLI">
                    <p className="text-[14px] text-(--text-2)" data-connect-cli>
                      Needs Node 24 or later, and no administrator rights: if <code className="font-mono text-[13px]">align</code> is not on this computer yet, it installs it into <code className="font-mono text-[13px]">~/.local</code> in your home folder, after checking the release&apos;s checksum. <code className="font-mono text-[13px]">align install</code> auto-detects Claude Code, Codex, Antigravity, Cursor, Gemini CLI, and OpenCode (there it adds local rules and spend only), then the terminal links to Align&apos;s device page (on a Mac it opens by itself): check the code matches your terminal, tick this workspace and press <strong>Approve</strong>. Keep the terminal open; it says &ldquo;Signed in as&rdquo; you when the device is connected, then how to share a folder. If a new terminal doesn&apos;t find <code className="font-mono text-[13px]">align</code>, run it as <code className="font-mono text-[13px]">~/.local/bin/align</code>.
                    </p>
                    <PasteLine label="align CLI" line={agentInstallLine(apps.data.url)} />
                  </Step>
                )}
              </ol>
            )}
            </Panel>
          </div>

          <div className="flex min-w-0 flex-col gap-4">
          <Panel eyebrow="What Align can tell" title="Connected is not the same as read">
            <dl className="flex flex-col gap-3 text-[14px]">
              <div className="flex flex-col gap-1">
                <dt className="font-semibold text-(--text-1)">Last connected</dt>
                <dd className="text-(--text-2)">The app&apos;s last request to Align, connecting and listing tools included. It says the app reached Align, not that it read anything.</dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="flex flex-wrap items-center gap-2 font-semibold text-(--text-1)">
                  Last read the goals <EvidenceLabel kind="receipt" size="s" />
                </dt>
                <dd className="text-(--text-2)">The app&apos;s last call that returned goals: Align served them and recorded it.</dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="flex flex-wrap items-center gap-2 font-semibold text-(--text-1)">
                  Never read <EvidenceLabel kind="unobserved" size="s" />
                </dt>
                <dd className="text-(--text-2)">Connected, but Align hasn&apos;t served it goals yet.</dd>
              </div>
            </dl>
            <p className="mt-3 border-t border-(--line) pt-3 text-[13px] text-(--text-3)">Align doesn&apos;t see which goal version an app has or what it does with it.</p>
          </Panel>

          <Panel eyebrow="This workspace" title={role === "owner" ? "Everyone's apps" : "Your apps"}>
            <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 text-[14px]">
              <dt className="text-(--text-2)">Connected</dt>
              <dd className="font-mono tabular-nums text-(--text-1)">{apps.data ? list.length : "–"}</dd>
              <dt className="text-(--text-2)">Have read the goals</dt>
              <dd className="font-mono tabular-nums text-(--text-1)">{apps.data ? read : "–"}</dd>
              <dt className="text-(--text-2)">Never read</dt>
              <dd className="font-mono tabular-nums text-(--text-1)">{apps.data ? list.length - read : "–"}</dd>
            </dl>
            <p className="mt-3 text-[13px] text-(--text-3)">{role === "owner" ? "As a workspace owner you see every connection here." : "You see the apps you connected. Owners see everyone's."}</p>
          </Panel>
          </div>
        </div>

        <Panel eyebrow="Two ways to connect" title="What Align can stop">
          <dl data-enforcement-panel className="grid min-w-0 grid-cols-1 gap-4 text-[14px] md:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1.5">
              <dt className="flex flex-wrap items-center gap-2 font-semibold text-(--text-1)">
                Coding agents (Agents tab) <Pill tone="green">Align can stop these agents</Pill>
              </dt>
              <dd className="space-y-1.5 text-(--text-2)">
                <p>
                  Claude Code, Codex, Antigravity, Cursor and Gemini CLI, connected on each computer with <code className="font-mono text-[13px]">align install</code>. After a Stop, or a hold on their goal, Align blocks the agent&apos;s next tool call. The rules and approvals set on that computer apply too.
                </p>
                <p>
                  OpenCode sessions can&apos;t be shared yet: your team&apos;s plan, a Goal Hold or a Stop does not reach them. Agents that run in a vendor&apos;s cloud don&apos;t run these hooks either.
                </p>
                <p className="text-[13px] text-(--text-3)">
                  Two limits: Align can&apos;t block Codex&apos;s own hosted tools (<code className="font-mono text-[12.5px]">web_search</code>). Cursor keeps its token counts to itself, so its cost reads &ldquo;No cost data from Cursor&rdquo;.
                </p>
              </dd>
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <dt className="flex flex-wrap items-center gap-2 font-semibold text-(--text-1)">
                AI apps connected here (listed below) <Pill tone="neutral">Align can&apos;t stop these apps</Pill>
              </dt>
              <dd className="space-y-1.5 text-(--text-2)">
                <p>
                  They read the workspace&apos;s goals through <code className="font-mono text-[13px]">/api/mcp</code>, and can add evidence links if you approve that. Align records when it sent an app the goals. A stop or a hold does not reach them.
                </p>
                <p className="text-[13px] text-(--text-3)">Align gets no token counts from them, so they are not in Spend.</p>
              </dd>
            </div>
          </dl>
        </Panel>

        <Panel eyebrow="Connections" title={apps.data ? `${list.length} ${list.length === 1 ? "app" : "apps"}` : "Connections"} padded={false}>
          <div className="p-4">
            {apps.loading && <p className="text-[14px] text-(--text-2)">Loading…</p>}
            {(apps.error ?? act.error) && (
              <p role="alert" className="text-[14px] text-(--st-declined)">
                {apps.error ?? act.error}
              </p>
            )}
            {apps.data && list.length === 0 && (
              // Owners get every connection; anyone else only their own, so only an owner's empty list is about the workspace.
              <EmptyState
                title={role === "owner" ? "No AI apps are connected to this workspace." : "None of your AI apps is connected."}
                body={
                  role === "owner"
                    ? "Nothing is reading this workspace's goals through an app yet. Connect one above; it is listed here once you approve it, and its first goal read is recorded under Last read the goals."
                    : role === "member"
                      ? "You see your own apps here; workspace owners see everyone's. Connect one above; it is listed here once you approve it, and its first goal read is recorded under Last read the goals."
                      : "You see your own apps here; workspace owners see everyone's."
                }
              />
            )}
            {list.length > 0 && (
              <div>
                <table className="w-full border-collapse text-[14px] max-md:block">
                  <thead className="max-md:sr-only">
                    <tr className="border-b border-(--line) text-left text-[12.5px] text-(--text-3)">
                      <th className="py-2 pr-3 font-medium">App</th>
                      <th className="py-2 pr-3 font-medium">Sends you back to</th>
                      <th className="py-2 pr-3 font-medium">Connected by</th>
                      <th className="py-2 pr-3 font-medium">Approved</th>
                      <th className="py-2 pr-3 font-medium">Last connected</th>
                      <th className="py-2 pr-3 font-medium">Last read the goals</th>
                      <th className="py-2 font-medium" />
                    </tr>
                  </thead>
                  <tbody className="max-md:flex max-md:flex-col max-md:gap-3">
                    {list.map((a) => {
                      const mine = a.user.id === detail.data?.me;
                      const cell = "py-2.5 pr-3 align-top text-(--text-1) max-md:flex max-md:gap-2 max-md:py-0.5 max-md:before:min-w-[10.5rem] max-md:before:text-(--text-3) max-md:before:content-[attr(data-label)]";
                      return (
                        <tr key={a.id} className="border-b border-(--line) last:border-b-0 max-md:flex max-md:flex-col max-md:rounded-(--radius-m) max-md:border max-md:border-(--line) max-md:bg-(--bg-raised) max-md:p-3">
                          <td className="py-2.5 pr-3 align-top max-md:pb-2">
                            <span className="font-semibold text-(--text-1)">{a.name}</span>
                            <div className="mt-1 flex flex-wrap items-center gap-2 text-[13px] text-(--text-2)">
                              <EvidenceLabel kind={a.last_read_at ? "receipt" : "unobserved"} size="s" />
                              {a.scopes.includes("changes:evidence") ? "Reads, and adds evidence links" : "Reads only"}
                            </div>
                          </td>
                          <td data-label="Sends you back to" className={`${cell} font-mono text-[13px]`}>
                            {a.redirect_host}
                          </td>
                          <td data-label="Connected by" className={cell}>
                            {mine ? `${a.user.name} (you)` : a.user.name}
                          </td>
                          <td data-label="Approved" className={cell}>
                            {when(a.approved_at)}
                          </td>
                          <td data-label="Last connected" className={cell}>
                            {a.last_used_at ? when(a.last_used_at) : "Never"}
                          </td>
                          <td data-label="Last read the goals" className={cell}>
                            {a.last_read_at ? when(a.last_read_at) : "Not seen yet"}
                          </td>
                          <td className="py-2.5 text-right align-top max-md:pt-2 max-md:text-left">
                            {role === "owner" || mine ? (
                              <button type="button" className={`${BTN} border-(--st-declined) text-(--st-declined) hover:bg-(--st-declined-soft)`} onClick={() => void disconnect(a)} disabled={act.busy}>
                                Disconnect
                              </button>
                            ) : (
                              <span className="text-[13px] text-(--text-3)">Only {a.user.name} or an owner can disconnect it</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <p className="mt-3 text-[13px] text-(--text-3)" data-apps-times>
                  Last connected is the app&apos;s last request to Align, connecting and listing tools included. Last read the goals is its last call that returned goals. Each is recorded at most every 5 minutes. Align doesn&apos;t see which goal version an app has or what it does with it.
                </p>
              </div>
            )}
          </div>
        </Panel>
        {role === "owner" && <ReadingCredentials ws={ws} me={me} />}
      </div>
    </Shell>
  );
}

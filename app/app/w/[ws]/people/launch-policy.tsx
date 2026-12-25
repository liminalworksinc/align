"use client";
import { useState } from "react";
import { api, Btn, Err, Field, Input, Loading, Note, Select, SignInAgain, useAction, useApi, when } from "../../../_ui/kit";
import type { Me } from "../../../_ui/server";
import type { WsDetail } from "../../../_ui/types";

type LaunchTier = "fast" | "standard" | "frontier";
type LaunchEffort = "low" | "medium" | "high" | "xhigh" | "max";
type CloudSessionPolicy = "allow" | "warn" | "block";
type BinaryCapabilityPolicy = "allow" | "block";

export interface LaunchPolicyData {
  default_tier: LaunchTier | null;
  max_effort_without_approval: LaunchEffort | null;
  allow_cloud_sessions: CloudSessionPolicy;
  allow_live_chrome: BinaryCapabilityPolicy;
  allow_remote_plugins: BinaryCapabilityPolicy;
  allowed_mcp_names: string[] | null;
  default_session_budget_usd: number | null;
  updated_at: string | null;
  updated_by: string | null;
  available: boolean;
}

interface Draft {
  default_tier: "" | LaunchTier;
  max_effort_without_approval: "" | LaunchEffort;
  allow_cloud_sessions: CloudSessionPolicy;
  allow_live_chrome: BinaryCapabilityPolicy;
  allow_remote_plugins: BinaryCapabilityPolicy;
  mcp_mode: "unrestricted" | "allowlist";
  mcp_list: string;
  default_session_budget_usd: string;
}

const TIER_LABELS: Record<LaunchTier, string> = {
  fast: "Fast",
  standard: "Standard",
  frontier: "Frontier",
};

const EFFORT_LABELS: Record<LaunchEffort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

const POLICY_LABELS: Record<CloudSessionPolicy, string> = {
  allow: "Allow",
  warn: "Warn",
  block: "Block",
};

function toDraft(p: LaunchPolicyData): Draft {
  return {
    default_tier: p.default_tier ?? "",
    max_effort_without_approval: p.max_effort_without_approval ?? "",
    allow_cloud_sessions: p.allow_cloud_sessions,
    allow_live_chrome: p.allow_live_chrome,
    allow_remote_plugins: p.allow_remote_plugins,
    mcp_mode: p.allowed_mcp_names === null ? "unrestricted" : "allowlist",
    mcp_list: p.allowed_mcp_names ? p.allowed_mcp_names.join(", ") : "",
    default_session_budget_usd: p.default_session_budget_usd === null ? "" : String(p.default_session_budget_usd),
  };
}

function defaultDraft(): Draft {
  return {
    default_tier: "",
    max_effort_without_approval: "",
    allow_cloud_sessions: "allow",
    allow_live_chrome: "allow",
    allow_remote_plugins: "allow",
    mcp_mode: "unrestricted",
    mcp_list: "",
    default_session_budget_usd: "",
  };
}

function draftToBody(d: Draft): Record<string, unknown> {
  const budgetText = d.default_session_budget_usd.trim();
  const budget = budgetText === "" ? null : Number(budgetText);
  const mcpNames =
    d.mcp_mode === "unrestricted"
      ? null
      : d.mcp_list
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
  return {
    default_tier: d.default_tier || null,
    max_effort_without_approval: d.max_effort_without_approval || null,
    allow_cloud_sessions: d.allow_cloud_sessions,
    allow_live_chrome: d.allow_live_chrome,
    allow_remote_plugins: d.allow_remote_plugins,
    allowed_mcp_names: mcpNames,
    default_session_budget_usd: budget,
  };
}

function summarizePolicy(p: LaunchPolicyData | null): string {
  if (!p) return "";
  if (!p.available) return "Not available on this server yet.";
  const parts: string[] = [];
  if (p.default_tier) parts.push(`Default tier: ${TIER_LABELS[p.default_tier]}`);
  if (p.max_effort_without_approval) parts.push(`Max effort without approval: ${EFFORT_LABELS[p.max_effort_without_approval]}`);
  if (p.allow_cloud_sessions !== "allow") parts.push(`Cloud sessions: ${p.allow_cloud_sessions}`);
  if (p.allow_live_chrome !== "allow") parts.push(`Live Chrome: ${p.allow_live_chrome}`);
  if (p.allow_remote_plugins !== "allow") parts.push(`Remote plugins: ${p.allow_remote_plugins}`);
  if (p.allowed_mcp_names !== null) {
    parts.push(p.allowed_mcp_names.length ? `MCP allowlist: ${p.allowed_mcp_names.length} allowed` : "MCP servers: none allowed");
  }
  if (p.default_session_budget_usd !== null) parts.push(`Default session budget: $${p.default_session_budget_usd}`);
  return parts.length ? `${parts.join(". ")}.` : "Default settings. No workspace launch restrictions are set.";
}

export function LaunchPolicySection({
  me,
  ws,
  owner,
  members,
}: {
  me: Me;
  ws: string;
  owner: boolean;
  members: WsDetail["members"];
}) {
  const url = `/api/v2/workspaces/${ws}/launch-policy`;
  const policy = useApi<LaunchPolicyData>(url);
  const act = useAction();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [savedNote, setSavedNote] = useState(false);

  const current = policy.data ? (draft ?? toDraft(policy.data)) : null;
  const dirty = draft !== null;
  const updaterName = policy.data?.updated_by
    ? members.find((m) => m.id === policy.data?.updated_by)?.name ?? null
    : null;

  const update = (patch: Partial<Draft>) => {
    if (!policy.data) return;
    setSavedNote(false);
    act.setError(null);
    setDraft({ ...(draft ?? toDraft(policy.data)), ...patch });
  };

  const saveBody = (body: Record<string, unknown>) => {
    setSavedNote(false);
    void act.run(
      async () => {
        await api<LaunchPolicyData>(url, { method: "PUT", body });
        setDraft(null);
        setSavedNote(true);
      },
      policy.reload,
      { said: "Saved launch policy." },
    );
  };

  return (
    <details data-launch-policy className="group/launch min-w-0 rounded-(--radius-m) border border-(--line) bg-(--bg-panel)">
      <summary className="flex min-h-[44px] cursor-pointer list-none items-start gap-2.5 px-4 py-3 [&::-webkit-details-marker]:hidden">
        <svg
          aria-hidden="true"
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="mt-[5px] shrink-0 text-(--text-2) group-open/launch:rotate-90"
        >
          <path d="m4.5 2.5 3.5 3.5-3.5 3.5" />
        </svg>
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold text-(--text-1)">Launch policy</h2>
          <p className="mt-0.5 text-[14px] text-(--text-2)" data-launch-policy-summary>
            {summarizePolicy(policy.data)}
          </p>
        </div>
      </summary>
      <div className="flex flex-col gap-4 border-t border-(--line) p-4">
        <p className="text-[14px] text-(--text-2)">
          Launch policies apply to Align-launched sessions and local hooks after a device syncs. They cannot stop sessions started directly outside Align.
        </p>
        {policy.loading && <Loading />}
        <Err>{policy.error}</Err>
        {policy.data && !policy.data.available && (
          <Note>Launch policy is not available on this server yet.</Note>
        )}
        {policy.data && policy.data.available && !owner && (
          <div className="flex flex-col gap-3" data-launch-policy-readonly>
            <dl className="grid gap-3 text-[14px] sm:grid-cols-2">
              <div>
                <dt className="text-(--text-3)">Default model tier</dt>
                <dd className="font-medium text-(--text-1)">{policy.data.default_tier ? TIER_LABELS[policy.data.default_tier] : "No default"}</dd>
              </div>
              <div>
                <dt className="text-(--text-3)">Max effort without approval</dt>
                <dd className="font-medium text-(--text-1)">{policy.data.max_effort_without_approval ? EFFORT_LABELS[policy.data.max_effort_without_approval] : "No limit"}</dd>
              </div>
              <div>
                <dt className="text-(--text-3)">Cloud sessions</dt>
                <dd className="font-medium text-(--text-1)">{POLICY_LABELS[policy.data.allow_cloud_sessions]}</dd>
              </div>
              <div>
                <dt className="text-(--text-3)">Live authenticated Chrome</dt>
                <dd className="font-medium text-(--text-1)">{POLICY_LABELS[policy.data.allow_live_chrome]}</dd>
              </div>
              <div>
                <dt className="text-(--text-3)">Remote plugins</dt>
                <dd className="font-medium text-(--text-1)">{POLICY_LABELS[policy.data.allow_remote_plugins]}</dd>
              </div>
              <div>
                <dt className="text-(--text-3)">Default session budget</dt>
                <dd className="font-medium text-(--text-1)">{policy.data.default_session_budget_usd === null ? "Unset" : `$${policy.data.default_session_budget_usd} USD`}</dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-(--text-3)">Allowed MCP servers</dt>
                <dd className="font-medium text-(--text-1) [overflow-wrap:anywhere]">
                  {policy.data.allowed_mcp_names === null
                    ? "Any MCP server (unrestricted)"
                    : policy.data.allowed_mcp_names.length
                      ? policy.data.allowed_mcp_names.join(", ")
                      : "None allowed"}
                </dd>
              </div>
            </dl>
            {policy.data.updated_at && (
              <p className="text-[13px] text-(--text-3)">
                Last updated {when(policy.data.updated_at)}
                {updaterName ? ` by ${updaterName}` : ""}.
              </p>
            )}
            <p className="text-[13px] text-(--text-3)">Only workspace owners can change the launch policy.</p>
          </div>
        )}
        {policy.data && policy.data.available && owner && current && (
          <form
            className="flex min-w-0 flex-col gap-3"
            data-launch-policy-form
            onSubmit={(e) => {
              e.preventDefault();
              const budgetText = current.default_session_budget_usd.trim();
              if (budgetText !== "") {
                const n = Number(budgetText);
                if (!Number.isFinite(n) || n < 0.01 || n > 10000) {
                  act.setError("Default session budget must be between 0.01 and 10000 USD.");
                  return;
                }
              }
              saveBody(draftToBody(current));
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Default model tier">
                <Select
                  name="launch-default-tier"
                  value={current.default_tier}
                  disabled={act.busy}
                  onChange={(e) => update({ default_tier: e.target.value as Draft["default_tier"] })}
                >
                  <option value="">No default</option>
                  <option value="fast">Fast</option>
                  <option value="standard">Standard</option>
                  <option value="frontier">Frontier</option>
                </Select>
              </Field>
              <Field label="Max effort without approval">
                <Select
                  name="launch-max-effort"
                  value={current.max_effort_without_approval}
                  disabled={act.busy}
                  onChange={(e) => update({ max_effort_without_approval: e.target.value as Draft["max_effort_without_approval"] })}
                >
                  <option value="">No limit</option>
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="xhigh">Extra high</option>
                  <option value="max">Max</option>
                </Select>
              </Field>
              <Field label="Cloud sessions">
                <Select
                  name="launch-allow-cloud"
                  value={current.allow_cloud_sessions}
                  disabled={act.busy}
                  onChange={(e) => update({ allow_cloud_sessions: e.target.value as CloudSessionPolicy })}
                >
                  <option value="allow">Allow</option>
                  <option value="warn">Warn</option>
                  <option value="block">Block</option>
                </Select>
              </Field>
              <Field label="Live authenticated Chrome">
                <Select
                  name="launch-allow-chrome"
                  value={current.allow_live_chrome}
                  disabled={act.busy}
                  onChange={(e) => update({ allow_live_chrome: e.target.value as BinaryCapabilityPolicy })}
                >
                  <option value="allow">Allow</option>
                  <option value="block">Block</option>
                </Select>
              </Field>
              <Field label="Remote plugins">
                <Select
                  name="launch-allow-remote-plugins"
                  value={current.allow_remote_plugins}
                  disabled={act.busy}
                  onChange={(e) => update({ allow_remote_plugins: e.target.value as BinaryCapabilityPolicy })}
                >
                  <option value="allow">Allow</option>
                  <option value="block">Block</option>
                </Select>
              </Field>
              <Field label="Default session budget (USD)" hint="Optional cap from 0.01 to 10000 USD. Leave blank for no default.">
                <Input
                  name="launch-default-budget"
                  type="number"
                  min="0.01"
                  max="10000"
                  step="0.01"
                  placeholder="Unset"
                  disabled={act.busy}
                  value={current.default_session_budget_usd}
                  onChange={(e) => update({ default_session_budget_usd: e.target.value })}
                />
              </Field>
            </div>
            <Field label="MCP server access">
              <Select
                name="launch-mcp-mode"
                value={current.mcp_mode}
                disabled={act.busy}
                onChange={(e) => update({ mcp_mode: e.target.value as Draft["mcp_mode"] })}
              >
                <option value="unrestricted">Allow any MCP server</option>
                <option value="allowlist">Allow only listed MCP servers</option>
              </Select>
            </Field>
            {current.mcp_mode === "allowlist" && (
              <Field
                label="Allowed MCP server names"
                hint="Comma-separated names using letters, digits, '.', '_', or '-' (up to 50). Leave blank to allow no MCP servers."
              >
                <Input
                  name="launch-allowed-mcp-names"
                  type="text"
                  placeholder="align-supervise, chrome-devtools"
                  disabled={act.busy}
                  value={current.mcp_list}
                  onChange={(e) => update({ mcp_list: e.target.value })}
                />
              </Field>
            )}
            {policy.data.updated_at && (
              <p className="text-[13px] text-(--text-3)">
                Last updated {when(policy.data.updated_at)}
                {updaterName ? ` by ${updaterName}` : ""}.
              </p>
            )}
            {act.reauth && (
              <SignInAgain me={me} next={`/app/w/${ws}/people`}>
                {act.reauth}
              </SignInAgain>
            )}
            <Err>{act.error}</Err>
            {savedNote && <Note>Saved. Paired devices receive this launch policy on their next sync.</Note>}
            <div className="flex flex-wrap gap-2">
              <Btn type="submit" disabled={act.busy || !dirty}>
                Save launch policy
              </Btn>
              <Btn
                kind="secondary"
                disabled={act.busy}
                onClick={() => saveBody(draftToBody(defaultDraft()))}
              >
                Reset to defaults
              </Btn>
            </div>
          </form>
        )}
      </div>
    </details>
  );
}

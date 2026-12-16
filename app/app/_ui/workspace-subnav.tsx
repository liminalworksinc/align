"use client";
import Link from "next/link";

export type RailPillar = "inbox" | "agents" | "plan" | "spend" | "people" | "computers" | "account";

/** Maps every legacy `tab` prop passed to `<Shell>` onto the 4 daily pillars + compact footer. */
export const TAB_TO_RAIL: Record<string, RailPillar> = {
  "Teammate inbox": "inbox",
  Inbox: "inbox",
  Relay: "inbox",
  Sessions: "agents",
  Apps: "agents",
  "Live Agents": "agents",
  Home: "plan",
  Goals: "plan",
  Proposals: "plan",
  Alignments: "plan",
  Asks: "plan",
  Work: "plan",
  Dependencies: "plan",
  Plan: "plan",
  Spend: "spend",
  Record: "spend",
  "Spend & Audit": "spend",
  People: "people",
  "Your computers": "computers",
  Devices: "computers",
  Account: "account",
};

/** Resolves the active rail pillar and sub-tab from the explicit `tab` prop, falling back to pathname for pages
 *  (like Record and Account) that omit `tab`. */
export function resolveWorkspaceNav(tab: string | undefined, pathname: string | null): { pillar: RailPillar | null; activeTab: string | undefined } {
  if (tab && TAB_TO_RAIL[tab]) {
    return { pillar: TAB_TO_RAIL[tab], activeTab: tab };
  }
  const p = pathname ?? "";
  if (/^\/app\/w\/[^/]+\/record(?:\/|$)/.test(p)) return { pillar: "spend", activeTab: "Record" };
  if (/^\/app\/w\/[^/]+\/spend(?:\/|$)/.test(p)) return { pillar: "spend", activeTab: "Spend" };
  if (/^\/app\/w\/[^/]+\/sessions(?:\/|$)/.test(p)) return { pillar: "agents", activeTab: "Sessions" };
  if (/^\/app\/w\/[^/]+\/apps(?:\/|$)/.test(p)) return { pillar: "agents", activeTab: "Apps" };
  if (/^\/app\/w\/[^/]+\/goals(?:\/|$)/.test(p)) return { pillar: "plan", activeTab: "Goals" };
  if (/^\/app\/w\/[^/]+\/(?:requests|decisions)(?:\/|$)/.test(p)) return { pillar: "plan", activeTab: "Proposals" };
  if (/^\/app\/w\/[^/]+\/alignments(?:\/|$)/.test(p)) return { pillar: "plan", activeTab: "Alignments" };
  if (/^\/app\/w\/[^/]+\/asks(?:\/|$)/.test(p)) return { pillar: "plan", activeTab: "Asks" };
  if (/^\/app\/w\/[^/]+\/work(?:\/|$)/.test(p)) return { pillar: "plan", activeTab: "Work" };
  if (/^\/app\/w\/[^/]+\/dependencies(?:\/|$)/.test(p)) return { pillar: "plan", activeTab: "Dependencies" };
  if (/^\/app\/w\/[^/]+\/people(?:\/|$)/.test(p)) return { pillar: "people", activeTab: "People" };
  if (/^\/app\/w\/[^/]+(?:\/|$)/.test(p)) return { pillar: "plan", activeTab: "Home" };
  if (/^\/app\/(?:inbox|relay)(?:\/|$)/.test(p)) return { pillar: "inbox", activeTab: "Teammate inbox" };
  if (/^\/app\/(?:devices|device|approval-key)(?:\/|$)/.test(p)) return { pillar: "computers", activeTab: "Your computers" };
  if (/^\/app\/account(?:\/|$)/.test(p)) return { pillar: "account", activeTab: "Account" };
  return { pillar: null, activeTab: tab };
}

interface SubNavItem {
  label: string;
  href: string;
  active: boolean;
  prefetch?: false;
}

function itemsForPillar(ws: string, pillar: RailPillar | null, activeTab: string | undefined, isOwner: boolean): SubNavItem[] {
  if (pillar === "plan") {
    return [
      { label: "Home", href: `/app/w/${ws}`, active: activeTab === "Home" || activeTab === "Plan" },
      { label: "Goals", href: `/app/w/${ws}/goals`, active: activeTab === "Goals" },
      { label: "Proposals", href: `/app/w/${ws}/requests`, active: activeTab === "Proposals" },
      { label: "Alignments", href: `/app/w/${ws}/alignments`, active: activeTab === "Alignments" },
      { label: "Asks", href: `/app/w/${ws}/asks`, active: activeTab === "Asks" },
      ...(activeTab === "Work" ? [{ label: "Work", href: `/app/w/${ws}/work`, active: true }] : []),
      ...(activeTab === "Dependencies" ? [{ label: "Dependencies", href: `/app/w/${ws}/dependencies`, active: true }] : []),
    ];
  }
  if (pillar === "agents") {
    return [
      { label: "Sessions", href: `/app/w/${ws}/sessions`, active: activeTab === "Sessions" || activeTab === "Live Agents" },
      { label: "Apps", href: `/app/w/${ws}/apps`, active: activeTab === "Apps" },
      { label: "Your computers", href: "/app/devices", active: false },
    ];
  }
  if (pillar === "spend") {
    return [
      { label: "Spend", href: `/app/w/${ws}/spend`, active: activeTab === "Spend" || activeTab === "Spend & Audit" },
      ...(isOwner || activeTab === "Record"
        ? [{ label: "Record", href: `/app/w/${ws}/record`, active: activeTab === "Record" }]
        : []),
    ];
  }
  if (pillar === "inbox") {
    return [
      { label: "Teammate inbox", href: `/app/inbox?workspace_id=${ws}`, active: true, prefetch: false },
      { label: "Your computers", href: "/app/devices", active: false },
    ];
  }
  return [];
}

/** Segmented sub-navigation strip for the active workspace pillar. Wraps cleanly on narrow viewports (390px and 320px)
 *  with zero horizontal overflow, while keeping `nav[aria-label="Workspace"]` scoped strictly to workspace views. */
export function WorkspaceSubNav({
  ws,
  pillar,
  activeTab,
  isOwner,
}: {
  ws: string;
  pillar: RailPillar | null;
  activeTab?: string;
  isOwner: boolean;
}) {
  const items = itemsForPillar(ws, pillar, activeTab, isOwner);
  if (items.length === 0) return null;

  return (
    <div className="border-b border-(--line) bg-(--bg-inset)/70 px-6 py-1.5 max-sm:px-4">
      <div className="mx-auto max-w-[1280px]">
        <nav
          aria-label="Workspace"
          data-workspace-subnav={pillar ?? undefined}
          className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-(--radius-s) border border-(--line-strong) bg-(--bg-panel) p-0.5"
        >
          {items.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              prefetch={item.prefetch}
              aria-current={item.active ? "page" : undefined}
              className={`inline-flex min-h-[30px] items-center rounded-[7px] px-2.5 py-1 text-[13px] transition-[color,background-color] outline-none focus-visible:ring-2 focus-visible:ring-(--focus) max-sm:min-h-[34px] max-sm:px-2 ${
                item.active
                  ? "bg-(--accent-soft) font-medium text-(--text-1) shadow-[inset_0_0_0_1px_var(--accent-text)]"
                  : "text-(--text-2) hover:bg-(--bg-raised) hover:text-(--text-1)"
              }`}
            >
              {item.label}
            </Link>
          ))}
        </nav>
      </div>
    </div>
  );
}

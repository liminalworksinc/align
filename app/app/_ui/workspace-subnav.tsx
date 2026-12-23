"use client";
import Link from "next/link";

export type RailPillar = "home" | "agents" | "spend" | "people" | "account";

/** The numbers in the menu (GET /api/v2/workspaces/<ws>/menu); null until read, or where there is none to show. */
export interface MenuCounts {
  needs: number | null;
  /** Some of it could not be read, so there may be more. */
  partial: boolean;
  /** There is no goal this person can see. */
  noGoals: boolean;
  teammates: number | null;
}

/** Maps every `tab` prop passed to `<Shell>`, the names used before included, onto the three parts of the menu. */
export const TAB_TO_RAIL: Record<string, RailPillar> = {
  Home: "home",
  Goals: "home",
  Proposals: "home",
  Alignments: "home",
  Asks: "home",
  Work: "home",
  Dependencies: "home",
  Agents: "agents",
  Apps: "agents",
  "Your computers": "agents",
  "Teammate requests": "agents",
  Spend: "spend",
  History: "spend",
  People: "people",
  Account: "account",
};
const OLD_TABS: Record<string, string> = { "Teammate inbox": "Teammate requests", Inbox: "Teammate requests", Relay: "Teammate requests", Sessions: "Agents", Devices: "Your computers", Record: "History" };

/** The part of the menu and the tab a page belongs to: from the `tab` it passes, else (Record, Account) its address. */
export function resolveWorkspaceNav(tab: string | undefined, pathname: string | null): { pillar: RailPillar | null; activeTab: string | undefined } {
  const named = tab && (OLD_TABS[tab] ?? tab);
  if (named && TAB_TO_RAIL[named]) return { pillar: TAB_TO_RAIL[named], activeTab: named };
  const p = pathname ?? "";
  const by = (t: string) => ({ pillar: TAB_TO_RAIL[t], activeTab: t });
  if (/^\/app\/w\/[^/]+\/record(?:\/|$)/.test(p)) return by("History");
  if (/^\/app\/w\/[^/]+\/spend(?:\/|$)/.test(p)) return by("Spend");
  if (/^\/app\/w\/[^/]+\/sessions(?:\/|$)/.test(p)) return by("Agents");
  if (/^\/app\/w\/[^/]+\/apps(?:\/|$)/.test(p)) return by("Apps");
  if (/^\/app\/w\/[^/]+\/goals(?:\/|$)/.test(p)) return by("Goals");
  if (/^\/app\/w\/[^/]+\/(?:requests|decisions)(?:\/|$)/.test(p)) return by("Proposals");
  if (/^\/app\/w\/[^/]+\/alignments(?:\/|$)/.test(p)) return by("Alignments");
  if (/^\/app\/w\/[^/]+\/asks(?:\/|$)/.test(p)) return by("Asks");
  if (/^\/app\/w\/[^/]+\/work(?:\/|$)/.test(p)) return by("Work");
  if (/^\/app\/w\/[^/]+\/dependencies(?:\/|$)/.test(p)) return by("Dependencies");
  if (/^\/app\/w\/[^/]+\/people(?:\/|$)/.test(p)) return by("People");
  if (/^\/app\/w\/[^/]+(?:\/|$)/.test(p)) return by("Home");
  if (/^\/app\/(?:inbox|relay)(?:\/|$)/.test(p)) return by("Teammate requests");
  if (/^\/app\/(?:devices|device|approval-key)(?:\/|$)/.test(p)) return by("Your computers");
  if (/^\/app\/account(?:\/|$)/.test(p)) return by("Account");
  return { pillar: null, activeTab: tab };
}

interface SubNavItem {
  label: string;
  href: string;
  prefetch?: false;
  /** How many wait here for this person. */
  count?: number | null;
}

/** A page outside /app/w/<ws> that belongs to a tab: the address says which workspace's menu to keep. */
export const inWorkspace = (path: string, ws: string) => `${path}?workspace_id=${ws}`;

function itemsForPillar(ws: string, pillar: RailPillar | null, activeTab: string | undefined, isOwner: boolean, counts: MenuCounts | null): SubNavItem[] {
  if (pillar === "home") {
    return [
      { label: "Home", href: `/app/w/${ws}` },
      { label: "Goals", href: `/app/w/${ws}/goals` },
      { label: "Proposals", href: `/app/w/${ws}/requests` },
      { label: "Alignments", href: `/app/w/${ws}/alignments` },
      { label: "Asks", href: `/app/w/${ws}/asks` },
      ...(activeTab === "Work" ? [{ label: "Work", href: `/app/w/${ws}/work` }] : []),
      ...(activeTab === "Dependencies" ? [{ label: "Dependencies", href: `/app/w/${ws}/dependencies` }] : []),
    ];
  }
  if (pillar === "agents") {
    return [
      { label: "Agents", href: `/app/w/${ws}/sessions` },
      { label: "Apps", href: `/app/w/${ws}/apps` },
      { label: "Your computers", href: inWorkspace("/app/devices", ws) },
      { label: "Teammate requests", href: inWorkspace("/app/inbox", ws), prefetch: false, count: counts?.teammates },
    ];
  }
  if (pillar === "spend") {
    return [
      { label: "Spend", href: `/app/w/${ws}/spend` },
      ...(isOwner || activeTab === "History" ? [{ label: "History", href: `/app/w/${ws}/record` }] : []),
    ];
  }
  return [];
}

/** How many wait for this person, beside a menu item or a tab. */
export function MenuCount({ n, more = false, what }: { n: number | null | undefined; more?: boolean; what: string }) {
  if (!n) return null;
  return (
    <>
      <span aria-hidden="true" data-menu-count={n} className="ml-1.5 inline-flex min-w-[20px] items-center justify-center rounded-full bg-(--accent) px-1.5 py-px text-[12px] font-semibold tabular-nums text-(--text-on-accent)">
        {n > 99 ? "99+" : `${n}${more ? "+" : ""}`}
      </span>
      <span className="sr-only">{`, ${more ? "at least " : ""}${n} ${what}`}</span>
    </>
  );
}

/** The tabs of the part of the menu this page belongs to. They wrap on a narrow window (390px and 320px) and never push
 *  the page sideways; `nav[aria-label="Workspace"]` is on workspace pages only. */
export function WorkspaceSubNav({
  ws,
  pillar,
  activeTab,
  isOwner,
  counts,
}: {
  ws: string;
  pillar: RailPillar | null;
  activeTab?: string;
  isOwner: boolean;
  counts: MenuCounts | null;
}) {
  const items = itemsForPillar(ws, pillar, activeTab, isOwner, counts);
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
              aria-current={item.label === activeTab ? "page" : undefined}
              className={`inline-flex min-h-[30px] items-center rounded-[7px] px-2.5 py-1 text-[13px] transition-[color,background-color] outline-none focus-visible:ring-2 focus-visible:ring-(--focus) max-sm:min-h-[34px] max-sm:px-2 ${
                item.label === activeTab
                  ? "bg-(--accent-soft) font-medium text-(--text-1) shadow-[inset_0_0_0_1px_var(--accent-text)]"
                  : "text-(--text-2) hover:bg-(--bg-raised) hover:text-(--text-1)"
              }`}
            >
              {item.label}
              <MenuCount n={item.count} what={item.count === 1 ? "waits for you" : "wait for you"} />
            </Link>
          ))}
        </nav>
      </div>
    </div>
  );
}

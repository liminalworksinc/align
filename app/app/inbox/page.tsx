import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { isV3LiveRelayOn } from "@/lib/v2/v3-relay-policy.mts";
import { Shell } from "../_ui/kit";
import { Panel } from "../_ui/ds";
import { PAGE_H1 } from "../_ui/page-title";
import { currentUser } from "../_ui/server";
import RelayInbox from "../relay/view";

export const metadata: Metadata = { title: "Teammate requests" };

type Props = { searchParams: Promise<{ workspace_id?: string }> };

export default function InboxPage({ searchParams }: Props) {
  return (
    <Suspense fallback={<main className="p-10 text-[16px] text-(--text-3)">Loading Align…</main>}>
      <Gate searchParams={searchParams} />
    </Suspense>
  );
}

async function Gate({ searchParams }: Props) {
  await connection();
  const { workspace_id } = await searchParams;
  if (workspace_id !== undefined && (typeof workspace_id !== "string" || !/^ws_[A-Za-z0-9_-]{1,90}$/.test(workspace_id))) {
    notFound();
  }
  const me = await currentUser();
  if (!isV3LiveRelayOn()) {
    const content = (
      <div className="mx-auto max-w-3xl space-y-5">
        <header className="space-y-1.5">
          <h1 className={PAGE_H1}>Teammate requests</h1>
          <p className="text-[15px] text-(--text-2)">Messages, code reviews and edit requests between you and your teammates.</p>
        </header>
        <Panel>
          <p className="text-[15px] text-(--text-2)">Teammate requests are not turned on for this server yet.</p>
        </Panel>
      </div>
    );
    if (me) {
      return (
        <Shell me={me} ws={workspace_id} tab="Teammate requests">
          {content}
        </Shell>
      );
    }
    return <main className="min-h-screen bg-(--bg-page) px-5 py-8 text-(--text-1)">{content}</main>;
  }
  return <RelayInbox key={workspace_id ?? "pick"} workspace={workspace_id} me={me} basePath="/app/inbox" />;
}

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { isV3LiveRelayOn } from "@/lib/v2/v3-relay-policy.mts";
import { currentUser } from "../_ui/server";
import RelayInbox from "./view";

export const metadata: Metadata = { title: "Teammate requests" };

type Props = { searchParams: Promise<{ workspace_id?: string }> };

export default function RelayPage({ searchParams }: Props) {
  return (
    <Suspense fallback={<main className="p-10 text-[16px] text-(--text-3)">Loading Align…</main>}>
      <Gate searchParams={searchParams} />
    </Suspense>
  );
}

async function Gate({ searchParams }: Props) {
  await connection();
  if (!isV3LiveRelayOn()) notFound();
  const { workspace_id } = await searchParams;
  if (typeof workspace_id !== "string" || !/^ws_[A-Za-z0-9_-]{1,90}$/.test(workspace_id)) notFound();
  const me = await currentUser();
  return <RelayInbox key={workspace_id} workspace={workspace_id} me={me} basePath="/app/relay" />;
}

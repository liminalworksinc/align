import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { isV3RelayEnabled } from "@/lib/v2/v3-relay-policy.mts";
import ConsentInbox from "./view";

type ConsentProps = { searchParams: Promise<{ workspace_id?: string }> };

export default function ConsentPage({ searchParams }: ConsentProps) {
  return (
    <Suspense fallback={<main className="p-10 text-zinc-500">Loading Align…</main>}>
      <ConsentGate searchParams={searchParams} />
    </Suspense>
  );
}

async function ConsentGate({ searchParams }: ConsentProps) {
  await connection();
  if (!isV3RelayEnabled()) notFound();
  const { workspace_id } = await searchParams;
  if (typeof workspace_id !== "string" || !/^ws_[A-Za-z0-9_-]{1,90}$/.test(workspace_id)) notFound();
  return <ConsentInbox key={workspace_id} workspace={workspace_id} />;
}

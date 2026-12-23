import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { isV3LiveRelayOn } from "@/lib/v2/v3-relay-policy.mts";
import { currentUser } from "../_ui/server";
import ApprovalKey from "./view";

export const metadata: Metadata = { title: "Approval key" };

type Props = { searchParams: Promise<{ code?: string }> };

export default function ApprovalKeyPage({ searchParams }: Props) {
  return (
    <Suspense fallback={<main className="p-10 text-[16px] text-(--text-3)">Loading Align…</main>}>
      <Gate searchParams={searchParams} />
    </Suspense>
  );
}

async function Gate({ searchParams }: Props) {
  await connection();
  if (!isV3LiveRelayOn()) notFound();
  const { code } = await searchParams;
  if (typeof code !== "string" || !/^[A-Za-z -]{8,12}$/.test(code)) notFound();
  const me = await currentUser();
  return <ApprovalKey key={code} code={code} me={me} />;
}

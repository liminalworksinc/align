import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { requireUser, signInOptions } from "../_ui/server";
import Shared from "./view";

export const metadata: Metadata = { title: "Shared records" };

export default function Page() {
  return (
    <Suspense fallback={<main className="p-10 text-[16px] text-(--text-3)">Loading Align…</main>}>
      <Inner />
    </Suspense>
  );
}

// Only where the operator set up Firebase (docs/v2/FIREBASE.md).
async function Inner() {
  const me = await requireUser("/app/shared");
  const { firebase } = signInOptions();
  if (!firebase) notFound();
  return <Shared me={me} firebase={firebase} />;
}

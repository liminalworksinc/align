import type { Metadata } from "next";
import { Suspense } from "react";
import { requireUser } from "../_ui/server";
import Devices from "./view";

export const metadata: Metadata = { title: "Your devices" };

export default function Page() {
  return (
    <Suspense fallback={<main className="p-10 text-[16px] text-(--text-3)">Loading Align…</main>}>
      <Inner />
    </Suspense>
  );
}

async function Inner() {
  const me = await requireUser("/app/devices");
  return <Devices me={me} />;
}

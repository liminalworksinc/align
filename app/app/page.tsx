import type { Metadata } from "next";
import { Suspense } from "react";
import { creationOptions, requireUser } from "./_ui/server";
import Home from "./view";

export const metadata: Metadata = { title: "Workspaces" };

export default function Page() {
  return (
    <Suspense fallback={<main className="p-10 text-[16px] text-(--text-3)">Loading Align…</main>}>
      <Inner />
    </Suspense>
  );
}

async function Inner() {
  const me = await requireUser("/app");
  return <Home me={me} creation={await creationOptions(me)} />;
}

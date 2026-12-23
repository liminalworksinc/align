import type { Metadata } from "next";
import { Suspense } from "react";
import { inWorkspace, requireUser } from "../../../_ui/server";
import { NotInWorkspace } from "../../../_ui/missing";
import Goals from "./view";

export const metadata: Metadata = { title: "Goals" };

export default function Page({ params }: PageProps<"/app/w/[ws]/goals">) {
  return (
    <Suspense fallback={<main className="p-10 text-[16px] text-zinc-500">Loading Align…</main>}>
      <Inner params={params} />
    </Suspense>
  );
}

async function Inner({ params }: { params: PageProps<"/app/w/[ws]/goals">["params"] }) {
  const { ws } = await params;
  const me = await requireUser(`/app/w/${ws}/goals`);
  if (!(await inWorkspace(me, ws))) return <NotInWorkspace me={me} />;
  return <Goals me={me} ws={ws} />;
}

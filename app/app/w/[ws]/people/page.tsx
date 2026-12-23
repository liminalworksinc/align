import type { Metadata } from "next";
import { Suspense } from "react";
import { config } from "@/lib/config";
import { inWorkspace, requireUser } from "../../../_ui/server";
import { NotInWorkspace } from "../../../_ui/missing";
import People from "./view";

export const metadata: Metadata = { title: "People" };

export default function Page({ params }: PageProps<"/app/w/[ws]/people">) {
  return (
    <Suspense fallback={<main className="p-10 text-[16px] text-(--text-3)">Loading Align…</main>}>
      <Inner params={params} />
    </Suspense>
  );
}

async function Inner({ params }: { params: PageProps<"/app/w/[ws]/people">["params"] }) {
  const { ws } = await params;
  const me = await requireUser(`/app/w/${ws}/people`);
  if (!(await inWorkspace(me, ws))) return <NotInWorkspace me={me} />;
  return <People me={me} ws={ws} local={!config().hosted} />;
}

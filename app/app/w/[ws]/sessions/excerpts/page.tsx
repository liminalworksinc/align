import type { Metadata } from "next";
import { Suspense } from "react";
import { inWorkspace, requireUser } from "../../../../_ui/server";
import { NotInWorkspace } from "../../../../_ui/missing";
import { Loading } from "../../../../_ui/kit";
import Excerpts from "./view";

export const metadata: Metadata = { title: "Shared excerpts" };

export default function Page({ params }: PageProps<"/app/w/[ws]/sessions/excerpts">) {
  return <Suspense fallback={<Loading />}><Inner params={params} /></Suspense>;
}

async function Inner({ params }: { params: PageProps<"/app/w/[ws]/sessions/excerpts">["params"] }) {
  const { ws } = await params;
  const me = await requireUser(`/app/w/${ws}/sessions/excerpts`);
  if (!(await inWorkspace(me, ws))) return <NotInWorkspace me={me} />;
  return <Excerpts me={me} ws={ws} />;
}

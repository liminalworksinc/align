import type { Metadata } from "next";
import { Suspense } from "react";
import { inWorkspace, requireUser } from "../../../_ui/server";
import { NotInWorkspace } from "../../../_ui/missing";
import Agents from "./view";

export const metadata: Metadata = { title: "Agents" };

export default function Page({ params, searchParams }: PageProps<"/app/w/[ws]/sessions">) {
  return (
    <Suspense fallback={<main className="p-10 text-[16px] text-zinc-500">Loading Align…</main>}>
      <Inner params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function Inner({ params, searchParams }: PageProps<"/app/w/[ws]/sessions">) {
  const { ws } = await params;
  // A link with a search or a filter keeps it through the sign-in.
  const query = new URLSearchParams(Object.entries(await searchParams).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])));
  const me = await requireUser(`/app/w/${ws}/sessions${query.size ? `?${query}` : ""}`);
  if (!(await inWorkspace(me, ws))) return <NotInWorkspace me={me} />;
  return <Agents me={me} ws={ws} />;
}

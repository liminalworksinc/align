import type { Metadata } from "next";
import { Suspense } from "react";
import { isRecentSignIn } from "@/lib/v2/http";
import { currentUser } from "../../_ui/server";
import HandoffInviteView from "./view";

export const metadata: Metadata = { title: "Teammate handoff" };

export default function Page({ params }: PageProps<"/app/h/[token]">) {
  return (
    <Suspense fallback={<main className="p-10 text-[16px] text-(--text-3)">Loading Align...</main>}>
      <Inner params={params} />
    </Suspense>
  );
}

async function Inner({ params }: { params: PageProps<"/app/h/[token]">["params"] }) {
  const { token } = await params;
  const me = await currentUser();
  return <HandoffInviteView me={me} token={token} recent={me ? isRecentSignIn(me.signedInAt) : false} />;
}

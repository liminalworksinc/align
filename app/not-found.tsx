import type { Metadata } from "next";
import Link from "next/link";
import { PAGE_H1 } from "./app/_ui/page-title";

export const metadata: Metadata = { title: "Page not found" };

// Every address with no page. It never says whether something exists that the person can't see.
export default function NotFound() {
  return (
    <main className="mx-auto max-w-xl p-10 text-[16px] text-(--text-2) max-sm:px-4">
      <h1 className={`${PAGE_H1} mb-3`}>Page not found</h1>
      <p className="mb-4">Nothing is at this address, or part of the link is missing. Open the link again from where you got it.</p>
      <Link href="/app" className="inline-flex items-center underline decoration-(--text-3) underline-offset-2 hover:text-(--text-1) max-sm:min-h-[44px]">
        Go to your workspaces
      </Link>
    </main>
  );
}

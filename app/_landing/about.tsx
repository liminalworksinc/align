import Link from "next/link";
import { AGENT_REPO } from "@/lib/paste-lines";
import { FOR_WHOM, WHAT_IT_DOES } from "./words";

// The sign-in and request-access pages are often the first thing a newcomer sees of Align (an invite, a link in a chat):
// above the form, what it is; below it, where to see it work and read its code. True on a local and a hosted server.

export function AboutAlign() {
  return (
    <p className="mb-3 text-[16px] text-(--text-1)" data-about-align>
      {FOR_WHOM} {WHAT_IT_DOES}
    </p>
  );
}

const LINK = "font-medium text-(--accent-text) underline underline-offset-2 max-sm:inline-flex max-sm:min-h-[44px] max-sm:items-center";

export function AboutLinks() {
  return (
    <p className="mt-5 flex flex-wrap gap-x-5 border-t border-(--line) pt-4 text-[15px]" data-about-links>
      <Link href="/" className={LINK}>
        See how Align works
      </Link>
      <a href={AGENT_REPO} target="_blank" rel="noopener noreferrer" className={LINK}>
        Source code on GitHub
      </a>
    </p>
  );
}

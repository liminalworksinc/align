import { PAGE_H1 } from "@/app/app/_ui/page-title";
import type { Metadata } from "next";
import Link from "next/link";
import { DocBlocks, TrustFrame } from "../_trust/doc";
import { TRUST_DOCS, trustBlocks } from "@/lib/trust/docs";
import { TRUST_FILL } from "@/lib/trust/entity";
import { parseInline, type Block } from "@/lib/trust/markdown.mts";

// /trust: the security pack (docs/trust): security overview, subprocessors, the retention schedule (docs/RETENTION.md),
// the DPA cover note and questionnaire answers, one section each, plus how to reach us. Public in both modes and on the
// hosted allowlist; the privacy policy is its own page, /privacy.
export const metadata: Metadata = { title: "Trust", description: "How Align protects data: security, subprocessors, retention, the DPA and questionnaire answers." };

const sections = TRUST_DOCS.filter((d) => d.page === "/trust");
/** A line with the contact placeholders filled (an email address becomes a mailto link). */
const line = (s: string) => parseInline(s, { prefix: "contact", fill: TRUST_FILL });
const contact = (s: string) => <DocBlocks blocks={[{ t: "para", c: line(s) }]} />;
/** The page in five lines. Each only repeats the documents below it (the security overview, the retention schedule, and
 *  answers 1, 2, 8 and 14 of the questionnaire): when one of those changes, change it here. */
const SUMMARY: Block[] = [
  {
    t: "list",
    ordered: false,
    items: [
      "**Sent from a shared session by default:** metadata, meaning the coding app, model, times, state, goal, token use with estimated cost, and hashes that stand for the repository and the edited files.",
      "**Stays on the computer by default:** prompts, replies, tool output, code and file contents.",
      "**Hosted Align runs on** one Fly.io server in San Jose, California, United States.",
      "**We do not have** a SOC 2 report, an ISO 27001 certification or an independent penetration test.",
      "**Write to us** at [SECURITY CONTACT EMAIL] about security, privacy or your data.",
    ].map((s) => ({ c: line(s), sub: null })),
  },
];

export default function Page() {
  return (
    <TrustFrame>
      <h1 className={`${PAGE_H1} mb-3`}>Trust</h1>
      <div data-trust-summary>
        <p className="mb-2">
          <strong className="font-semibold text-(--text-1)">Draft, under review.</strong> In short:
        </p>
        <DocBlocks blocks={SUMMARY} />
      </div>
      <p className="mb-4">
        Shared sessions send metadata by default, including in local mode. By default, your prompts, replies and tool output stay on your machine. For optional goal suggestions, your selected service receives the first prompt, branch,
        saved repository alias and eligible goal ids and titles. You can also choose to send the final reply and applicable limits to the decision service your workspace owner configures, or share a selected excerpt with named readers through Align. These documents are drafts under review.
      </p>
      <ul className="mb-6 list-disc pl-6">
        {sections.map((d) => (
          <li key={d.id} className="mb-1 max-sm:mb-0">
            <a href={`#${d.id}`} className="inline-flex items-center underline decoration-(--text-3) underline-offset-2 hover:text-(--text-1) max-sm:min-h-[44px]">
              {d.title}
            </a>
          </li>
        ))}
        <li className="mb-1 max-sm:mb-0">
          <Link href="/privacy" className="inline-flex items-center underline decoration-(--text-3) underline-offset-2 hover:text-(--text-1) max-sm:min-h-[44px]">
            Privacy policy
          </Link>
        </li>
        <li className="mb-1 max-sm:mb-0">
          <a href="#contact" className="inline-flex items-center underline decoration-(--text-3) underline-offset-2 hover:text-(--text-1) max-sm:min-h-[44px]">
            Contact
          </a>
        </li>
      </ul>
      {sections.map((d) => (
        <section key={d.id} id={d.id} className="scroll-mt-6 border-t border-(--line) pt-2">
          <DocBlocks blocks={trustBlocks(d)} shift={1} />
        </section>
      ))}
      <section id="contact" className="scroll-mt-6 border-t border-(--line) pt-2">
        <h2 className="mt-10 mb-3 text-[24px] font-semibold text-(--text-1)">Contact</h2>
        {contact("Security reports: [SECURITY CONTACT EMAIL]. Privacy questions, data requests and the DPA: [PRIVACY CONTACT EMAIL].")}
        {contact("[LEGAL ENTITY].")}
      </section>
    </TrustFrame>
  );
}

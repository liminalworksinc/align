import Link from "next/link";
import type { Part } from "@/lib/v2/record";

/** What people typed keeps its own writing direction. A link that is such a text (a goal's title) is set apart whole; one
 *  with a name inside a sentence ("Priya's proposal") has only that name set apart already (iso, lib/v2/text-core.mts):
 *  the English around it must not take the name's direction. */
const Text = ({ of }: { of: string }) => (of.includes("\u2068") ? of : <bdi>{of}</bdi>);

/** A recorded sentence (lib/v2/record.ts) after the person's name: plain words, with a link for each thing it names.
 *  `onReview` opens the proposal `review` names in the page's drawer instead of its record. */
export function Say({ say, review, onReview }: { say: Part[]; review?: { goal: string; id: string } | null; onReview?: (goal: string, id: string) => void }) {
  const link = "text-left text-(--accent-text) underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus)";
  return (
    <span className="[overflow-wrap:anywhere]" data-say>
      {say.map((p, i) =>
        typeof p === "string" ? (
          p
        ) : review && onReview && p.href.endsWith(`cr=${review.id}`) ? (
          <button key={i} type="button" className={`${link} inline max-sm:min-h-0`} onClick={() => onReview(review.goal, review.id)} data-since-open={review.id}>
            <Text of={p.text} />
          </button>
        ) : (
          <Link key={i} href={p.href} className={link}>
            <Text of={p.text} />
          </Link>
        ),
      )}
    </span>
  );
}

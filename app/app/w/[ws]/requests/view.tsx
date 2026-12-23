"use client";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import { useCallback, useState } from "react";
import { Desk } from "@/app/app/_ui/b/desk";
import { Shell } from "../../../_ui/kit";
import { useLiveReload } from "../../../_ui/live";
import type { Me } from "../../../_ui/server";
import { BudgetRequestsTab } from "../spend/budgets";
import { ReviewDrawer, useReview } from "../review-drawer";

// The workspace's Proposals: the decision desk (every change request this person can read, by what it needs from them).
// A row opens the same review drawer Home uses (?review=<goal>.<id>, with &choice=<choice> from a row's action button).
export default function Requests({ me, ws }: { me: Me; ws: string }) {
  const [review, setReview] = useReview();
  const [reloadToken, setReloadToken] = useState(0);
  // Stable: the Drawer re-takes focus whenever onClose changes, which would pull it off a notice.
  const closeReview = useCallback(() => setReview(null), [setReview]);
  const changed = useCallback(() => setReloadToken((t) => t + 1), []);
  // A read for a move on the live stream also bumps liveToken, so the desk can mark what that read adds or changes
  // (LIM-2516). A decision made in this page's own drawer goes through `changed` alone and marks nothing.
  const [liveToken, setLiveToken] = useState(0);
  const changedLive = useCallback(() => {
    setLiveToken((t) => t + 1);
    changed();
  }, [changed]);
  useLiveReload(ws, ["changes", "home"], changedLive);
  return (
    <Shell me={me} ws={ws} tab="Proposals">
      <h1 tabIndex={-1} className={`${PAGE_H1} mb-2`}>Proposals</h1>
      <p className="mb-5 max-w-prose text-[15px] text-(--text-2)">A proposal asks to change a goal. Nothing reaches an agent until someone who decides on the goal approves it and it is launched.</p>
      <Desk ws={ws} me={me.id} selectedId={review?.id ?? null} reloadToken={reloadToken} liveToken={liveToken} />
      <BudgetRequestsTab ws={ws} reloadToken={reloadToken} />
      {/* The drawers break words only where needed, so a short label ("Close", "Esc") never splits at 320. */}
      <div className="[overflow-wrap:break-word]">
        {review && <ReviewDrawer key={`${review.id}:${review.choice ?? ""}`} ws={ws} goal={review.goal} id={review.id} me={me.id} choice={review.choice} onPick={(c) => setReview({ goal: review.goal, id: review.id, choice: c })} onClose={closeReview} onChanged={changed} />}
      </div>
    </Shell>
  );
}

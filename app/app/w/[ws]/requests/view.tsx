"use client";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import { useCallback, useState } from "react";
import { Desk } from "@/app/app/_ui/b/desk";
import { Shell } from "../../../_ui/kit";
import { useLiveReload } from "../../../_ui/live";
import type { Me } from "../../../_ui/server";
import { BudgetRequestsTab } from "../spend/budgets";
import { ReviewDrawer, useReview } from "../review-drawer";

// The workspace Requests tab: the decision desk (every change request this person can read, by what it needs from them).
// A row opens the same review drawer Home uses (?review=<goal>.<id>, with &choice=<choice> from a row's action button).
export default function Requests({ me, ws }: { me: Me; ws: string }) {
  const [review, setReview] = useReview();
  const [reloadToken, setReloadToken] = useState(0);
  // Stable: the Drawer re-takes focus whenever onClose changes, which would pull it off a notice.
  const closeReview = useCallback(() => setReview(null), [setReview]);
  const changed = useCallback(() => setReloadToken((t) => t + 1), []);
  useLiveReload(ws, ["changes", "home"], changed);
  return (
    <Shell me={me} ws={ws} tab="Proposals">
      <h1 className={`${PAGE_H1} mb-5`}>Goal proposals</h1>
      <Desk ws={ws} me={me.id} selectedId={review?.id ?? null} reloadToken={reloadToken} />
      <BudgetRequestsTab ws={ws} reloadToken={reloadToken} />
      {/* The drawers break words only where needed, so a short label ("Close", "Esc") never splits at 320. */}
      <div className="[overflow-wrap:break-word]">
        {review && <ReviewDrawer key={`${review.id}:${review.choice ?? ""}`} ws={ws} goal={review.goal} id={review.id} me={me.id} choice={review.choice} onPick={(c) => setReview({ goal: review.goal, id: review.id, choice: c })} onClose={closeReview} onChanged={changed} />}
      </div>
    </Shell>
  );
}

import { EvidenceLabel, EvidenceSummary, hasEvidence, type Delivery } from "../ds";
import type { EvidenceCounts, Need } from "./needs";

/** Evidence counts as labelled chips, one per class present. */
export function EvidenceChips({ e }: { e: EvidenceCounts }) {
  return (
    <>
      {e.receipt > 0 && <EvidenceLabel kind="receipt" detail={e.receipt > 1 ? String(e.receipt) : undefined} size="s" />}
      {e.agent_reported > 0 && <EvidenceLabel kind="reported" detail={String(e.agent_reported)} size="s" />}
      {e.not_observed > 0 && <EvidenceLabel kind="unobserved" size="s" />}
      {e.self_reported > 0 && <EvidenceLabel kind="self" detail={String(e.self_reported)} size="s" />}
    </>
  );
}

/** Where a row opens: a change request's review (`?review=<goal>.<id>`, on the page that mounts this list), else the tab
 *  that holds that kind. */
export function needHref(ws: string, n: Need, base = ""): string {
  if (n.href) return n.href;
  if (n.review) return `${base}${n.review}`;
  if (n.kind === "agent_declined" && n.goal) return `/app/w/${ws}/goals/${n.goal.id}#agents-on-goal`;
  const tab = n.kind === "team_ask" ? "asks" : n.kind === "alignment" ? "alignments" : n.kind === "app_behind" ? "apps" : "";
  return `/app/w/${ws}${tab ? `/${tab}` : ""}`;
}

/** The full inbox and the brief must describe the same evidence, including gaps. */
export function NeedEvidence({ ws, need, values }: {
  ws: string;
  need: Need;
  values: ReadonlyMap<string, Delivery>;
}) {
  const { cr, kind, phase } = need;
  if (need.outcome) return <EvidenceLabel kind="self" size="s" />;
  if (!cr) return <EvidenceChips e={need.evidence} />;
  if (kind === "decide" && phase === "needs_you" && !hasEvidence(cr))
    return <span className="text-xs text-(--text-3)">No evidence attached</span>;
  if (kind === "launch" && phase !== "done" && cr.approved_without_evidence)
    return <span className="text-xs text-(--text-3)">Approved without evidence</span>;
  return <EvidenceSummary ws={ws} cr={cr} variant="inline" max={2} value={cr.launch === "launched" ? values.get(cr.id) : null} />;
}

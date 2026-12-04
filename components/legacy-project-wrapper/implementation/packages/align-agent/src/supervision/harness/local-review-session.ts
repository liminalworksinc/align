import { randomUUID } from "node:crypto";

/** A single inert selection. No input bytes, Goal, live session discovery, or checkout resolution. */
export const LOCAL_REVIEW_FIXTURE_SCOPE = Object.freeze({
  owner: "synthetic-owner", device: "synthetic-device", origin: "synthetic-local-harness",
  executor: "synthetic-local-reviewer", epoch: 1, purpose: "documentation-review",
  snapshot: "synthetic-doc-selection", attempt: 1,
} as const);

export const REVIEW_OBSERVATION_STATES = Object.freeze({
  verifier: Object.freeze(["awaiting_decision", "lease_confirmation_observed", "author_confirmation_observed", "cancelled", "invalidated"] as const),
  lease: Object.freeze(["prepared", "active", "ended", "expired", "revoked", "exhausted", "invalidated"] as const),
  issuer: Object.freeze(["not_issued", "issued", "consumed", "expired", "revoked"] as const),
  broker: Object.freeze(["not_sent", "sent", "send_unknown", "result_available", "result_withheld"] as const),
  relay: Object.freeze(["awaiting_receipt", "awaiting_payload", "queued", "held", "claimed", "withdrawn", "expired"] as const),
});

type Source = keyof typeof REVIEW_OBSERVATION_STATES;
type State<K extends Source> = typeof REVIEW_OBSERVATION_STATES[K][number];
type Observation<K extends Source> = Readonly<{ revision: number; state: State<K> }>;
type StatusReader<K extends Source> = (binding: Readonly<{
  scope: typeof LOCAL_REVIEW_FIXTURE_SCOPE; reviewId: string;
}>) => Observation<K> | null;

/** Startup-injected, scoped reads of local synthetic evidence only. Revisions must order each
 * source independently. Null means evidence unavailable, not a confirmed denial or no-send.
 * Report `not_sent` only for an explicit no-send record, not for an idle or unresolved dispatch.
 * These ports must not verify/consume decisions, issue grants, call providers, or query a remote relay. */
export type LocalReviewStatusPorts = Readonly<{ [K in Source]: StatusReader<K> }>;

type Report<K extends Source> = {
  last_confirmed: State<K> | null;
  observation: "confirmed" | "unavailable" | "not_checked";
};

function observe<K extends Source>(
  read: StatusReader<K>, states: readonly State<K>[], binding: Parameters<StatusReader<K>>[0],
) {
  let last: Observation<K> | null = null;
  return (check: boolean): Report<K> => {
    if (!check) return { last_confirmed: last?.state ?? null, observation: "not_checked" };
    try {
      const value = read(binding);
      if (value) {
        const { state, revision } = value;
        if (states.includes(state) && Number.isSafeInteger(revision) && revision >= 0 &&
            (!last || revision > last.revision || (revision === last.revision && state === last.state))) {
          last = { state, revision };
          return { last_confirmed: state, observation: "confirmed" };
        }
      }
    } catch {
      // Never relay error details or convert a lost status read into a failure/no-send claim.
    }
    return { last_confirmed: last?.state ?? null, observation: "unavailable" };
  };
}

const MODE = "synthetic_local" as const;

export function createLocalReviewSession(ports: LocalReviewStatusPorts) {
  const binding = Object.freeze({ scope: LOCAL_REVIEW_FIXTURE_SCOPE, reviewId: randomUUID() });
  const verifier = observe(ports.verifier, REVIEW_OBSERVATION_STATES.verifier, binding);
  const lease = observe(ports.lease, REVIEW_OBSERVATION_STATES.lease, binding);
  const issuer = observe(ports.issuer, REVIEW_OBSERVATION_STATES.issuer, binding);
  const broker = observe(ports.broker, REVIEW_OBSERVATION_STATES.broker, binding);
  const relay = observe(ports.relay, REVIEW_OBSERVATION_STATES.relay, binding);
  let prepared = false;
  const draft = () => ({ review_id: binding.reviewId, mode: MODE, draft: "prepared" as const, grants_authority: false as const });
  return {
    prepare() {
      // Idempotent and inert, even if ports have other state. Nothing is sent or invoked.
      prepared = true;
      return draft();
    },
    poll(reviewId: string) {
      if (!prepared || reviewId !== binding.reviewId) return null;
      const decision = verifier(true);
      // This only gates metadata display. It is not an authority check. No downstream
      // reads before an author observation; once observed, subsequent loss cannot erase history.
      const authorObserved = decision.observation === "confirmed" && decision.last_confirmed === "author_confirmation_observed";
      return {
        ...draft(), status: { verifier: decision, lease: lease(true), issuer: issuer(authorObserved),
          broker: broker(authorObserved), relay: relay(authorObserved) },
      };
    },
  };
}

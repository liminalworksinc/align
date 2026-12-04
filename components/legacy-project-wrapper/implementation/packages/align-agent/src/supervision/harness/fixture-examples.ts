// Invented copy for the rehearsal. These are not invocation phrases or real inputs.
export const REVIEW_EXAMPLE = "empty_state_copy";
export const WEB_EXAMPLE = "claude_web_note";
export const FOLLOW_UPS = Object.freeze(["returning_reader", "next_action"] as const);
export const MAX_FIXTURE_TURNS = 3;

export const EXAMPLE_SCOPE = Object.freeze({
  from: "Generated harness conversation",
  to: "Simulated Codex reviewer",
  scope: "Generated empty-state copy; read-only, no tools or writes",
  destination: "Simulated provider, fixture account, fixture-only retention terms",
  limits: "At most three fixture turns; the core may impose a tighter limit or expiry",
  whatHappensNext: "Request a separate decision. This conversation cannot approve or authorize dispatch.",
});

export const LOCAL_FALLBACK = "You can still review the generated example locally: check that the empty state explains why it is empty and names one next action. This checklist is not derived from the blocked result.";

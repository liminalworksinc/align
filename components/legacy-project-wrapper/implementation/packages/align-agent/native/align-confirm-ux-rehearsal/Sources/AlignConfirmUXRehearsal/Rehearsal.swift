/// Each case selects a fixed example, not a live request or caller-supplied text.
public enum RehearsalExample: CaseIterable, Sendable {
    case localReview
    case localReviewWithProposedDestination
    case separateEgress
    case heldReceipt
}

public struct ConfirmationRehearsal: Sendable {
    public enum Field: String, CaseIterable, Sendable {
        case from = "From"
        case to = "To"
        case scope = "Scope"
        case limits = "Limits"
        case destinationAndRetention = "Destination & retention"
        case whatHappensNext = "What happens next"

        public var accessibilityLabel: String {
            self == .destinationAndRetention ? "Destination and retention" : rawValue
        }
    }

    public enum Action: CaseIterable, Sendable {
        case acknowledgeRehearsal
        case cancel

        public var title: String {
            switch self {
            case .acknowledgeRehearsal: "Acknowledge rehearsal"
            case .cancel: "Cancel"
            }
        }

        public var accessibilityHint: String {
            switch self {
            case .acknowledgeRehearsal: "Records a rehearsal acknowledgment on this screen only."
            case .cancel: "Ends the rehearsal without changing any permissions."
            }
        }

        public var outcomeMessage: String {
            switch self {
            case .acknowledgeRehearsal: "Rehearsal acknowledged. Nothing ran or was sent. No permissions changed."
            case .cancel: "Rehearsal canceled. Nothing ran or was sent. No permissions changed."
            }
        }
    }

    public static let warning = "REHEARSAL ONLY — DOES NOT AUTHORIZE TRANSFERS"
    public static let defaultAction: Action = .cancel

    public let example: RehearsalExample

    public init(example: RehearsalExample) {
        self.example = example
    }

    public var title: String {
        switch example {
        case .localReview, .localReviewWithProposedDestination: "Local review rehearsal"
        case .separateEgress: "Separate egress rehearsal"
        case .heldReceipt: "Held receipt reconfirmation rehearsal"
        }
    }

    public func value(for field: Field) -> String {
        switch field {
        case .from:
            "Fixture person A on fixture device A, in fixture workspace A."
        case .to:
            switch example {
            case .localReview, .localReviewWithProposedDestination:
                "Fixture local reviewer, thread A (epoch 1)."
            case .separateEgress:
                "Fixture provider A, via fixture endpoint A and fixture account A."
            case .heldReceipt:
                "Fixture held receipt target, session B (epoch 1)."
            }
        case .scope:
            switch example {
            case .localReview, .localReviewWithProposedDestination:
                "Fixture snapshot A only, for a read-only second opinion. No tools, writes, shell, tests, or delegation."
            case .separateEgress:
                "Fixture lease A and fixture redacted-text input class only. No tools, writes, shell, tests, or delegation."
            case .heldReceipt:
                "Reconfirm fixture request A, hold revision 2, only."
            }
        case .limits:
            switch example {
            case .localReview, .localReviewWithProposedDestination, .separateEgress:
                "At most 2 requests, 512 input bytes, 256 output bytes, 10 seconds of runtime, and 3 local resource units. " +
                "Decide before 12:05 UTC on 1 January 2030; the fixture lease ends at 12:10 UTC."
            case .heldReceipt:
                "Decide before 12:05 UTC on 1 January 2030. " +
                "The original deadline (12:10 UTC that day) is not extended."
            }
        case .destinationAndRetention:
            switch example {
            case .localReview:
                "Local only. No provider destination or provider retention applies."
            case .localReviewWithProposedDestination:
                "Proposed separately, not approved by local review: \(Self.fixtureDestination)"
            case .separateEgress:
                Self.fixtureDestination
            case .heldReceipt:
                "No disclosure. Delivery destination and retention require separate current checks."
            }
        case .whatHappensNext:
            switch example {
            case .localReview, .localReviewWithProposedDestination:
                "This example models local review only. Provider egress and cloud result return require separate authority."
            case .separateEgress:
                "No send occurs. Each outbound request would need a fresh, exact-byte grant from an independent issuer. " +
                "Cloud result return requires separate authority."
            case .heldReceipt:
                "Reconfirmation does not deliver the item, authorize execution, or release the hold."
            }
        }
    }

    /// Inert plain text, with no user input, action handling, or external reads.
    public var plainText: String {
        ([Self.warning, title] + Field.allCases.map { "\($0.rawValue): \(value(for: $0))" } + [
            "Default action: \(Self.defaultAction.title).",
            "Other action: \(Action.acknowledgeRehearsal.title). Nothing runs or is sent."
        ]).joined(separator: "\n")
    }

    private static let fixtureDestination =
        "Fixture provider A, fixture endpoint A, fixture account A; " +
        "synthetic retention terms revision R1 (up to 24 hours in this example). " +
        "No data is actually sent or retained."
}

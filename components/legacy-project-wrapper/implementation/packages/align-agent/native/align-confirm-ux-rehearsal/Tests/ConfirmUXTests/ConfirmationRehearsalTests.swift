import XCTest
import AlignConfirmUXRehearsal

final class ConfirmationRehearsalTests: XCTestCase {
    func testEveryExampleStartsWithWarningAndUsesOrderedFields() {
        let expectedLabels = ["From", "To", "Scope", "Limits", "Destination & retention", "What happens next"]
        let fields = ConfirmationRehearsal.Field.allCases
        XCTAssertEqual(fields.map(\.rawValue), expectedLabels)
        XCTAssertEqual(RehearsalExample.allCases.count, 4)

        for example in RehearsalExample.allCases {
            let model = ConfirmationRehearsal(example: example)
            let lines = model.plainText.components(separatedBy: "\n")
            XCTAssertEqual(lines, [
                "REHEARSAL ONLY — DOES NOT AUTHORIZE TRANSFERS", model.title
            ] + fields.map { "\($0.rawValue): \(model.value(for: $0))" } + [
                "Default action: Cancel.",
                "Other action: Acknowledge rehearsal. Nothing runs or is sent."
            ])
            for field in fields {
                let value = model.value(for: field)
                XCTAssertFalse(value.isEmpty)
                XCTAssertFalse(value.contains(where: \.isNewline))
            }
        }
    }

    func testAccessibilityTextNamesEveryFieldAndAction() {
        XCTAssertEqual(ConfirmationRehearsal.Field.allCases.map(\.accessibilityLabel), [
            "From", "To", "Scope", "Limits", "Destination and retention", "What happens next"
        ])
        XCTAssertEqual(ConfirmationRehearsal.Action.allCases.map(\.title), ["Acknowledge rehearsal", "Cancel"])
        XCTAssertEqual(ConfirmationRehearsal.Action.acknowledgeRehearsal.accessibilityHint,
                       "Records a rehearsal acknowledgment on this screen only.")
        XCTAssertEqual(ConfirmationRehearsal.Action.cancel.accessibilityHint,
                       "Ends the rehearsal without changing any permissions.")
    }

    func testCancelIsDefaultAndNeitherActionAuthorizesAnything() {
        XCTAssertEqual(ConfirmationRehearsal.defaultAction, .cancel)
        XCTAssertEqual(ConfirmationRehearsal.Action.cancel.outcomeMessage,
                       "Rehearsal canceled. Nothing ran or was sent. No permissions changed.")
        XCTAssertEqual(ConfirmationRehearsal.Action.acknowledgeRehearsal.outcomeMessage,
                       "Rehearsal acknowledged. Nothing ran or was sent. No permissions changed.")
    }

    func testLocalReviewNamesBoundedScopeWithoutProviderRetention() {
        let local = ConfirmationRehearsal(example: .localReview)
        XCTAssertTrue(local.value(for: .from).contains("Fixture person A on fixture device A"))
        XCTAssertTrue(local.value(for: .to).contains("Fixture local reviewer"))
        XCTAssertTrue(local.value(for: .scope).contains("No tools, writes, shell, tests, or delegation."))
        for ceiling in ["2 requests", "512 input bytes", "256 output bytes", "10 seconds", "3 local resource units", "12:05 UTC", "12:10 UTC"] {
            XCTAssertTrue(local.value(for: .limits).contains(ceiling), ceiling)
        }
        XCTAssertEqual(local.value(for: .destinationAndRetention),
                       "Local only. No provider destination or provider retention applies.")
    }

    func testProposedDestinationDoesNotTurnLocalReviewIntoEgress() {
        let local = ConfirmationRehearsal(example: .localReview)
        let proposed = ConfirmationRehearsal(example: .localReviewWithProposedDestination)
        for field in ConfirmationRehearsal.Field.allCases where field != .destinationAndRetention {
            XCTAssertEqual(local.value(for: field), proposed.value(for: field))
        }
        let destination = proposed.value(for: .destinationAndRetention)
        XCTAssertTrue(destination.hasPrefix("Proposed separately, not approved by local review:"))
        XCTAssertTrue(destination.contains("fixture account A; synthetic retention terms revision R1"))
        XCTAssertTrue(proposed.value(for: .whatHappensNext).contains("require separate authority"))
    }

    func testSeparateEgressNamesDestinationAndStillSendsNothing() {
        let egress = ConfirmationRehearsal(example: .separateEgress)
        XCTAssertTrue(egress.value(for: .scope).contains("Fixture lease A and fixture redacted-text input class only."))
        for text in ["Fixture provider A", "fixture endpoint A", "fixture account A", "revision R1", "up to 24 hours", "No data is actually sent or retained."] {
            XCTAssertTrue(egress.value(for: .destinationAndRetention).contains(text), text)
        }
        XCTAssertTrue(egress.value(for: .whatHappensNext).contains("fresh, exact-byte grant from an independent issuer"))
        XCTAssertTrue(egress.value(for: .whatHappensNext).contains("Cloud result return requires separate authority."))
    }

    func testHeldReceiptPreservesOriginalDeadlineAndDoesNotReleaseHold() {
        let held = ConfirmationRehearsal(example: .heldReceipt)
        XCTAssertTrue(held.value(for: .to).contains("session B (epoch 1)"))
        XCTAssertEqual(held.value(for: .scope), "Reconfirm fixture request A, hold revision 2, only.")
        XCTAssertEqual(held.value(for: .limits),
                       "Decide before 12:05 UTC on 1 January 2030. The original deadline (12:10 UTC that day) is not extended.")
        XCTAssertTrue(held.value(for: .destinationAndRetention).hasPrefix("No disclosure."))
        XCTAssertEqual(held.value(for: .whatHappensNext),
                       "Reconfirmation does not deliver the item, authorize execution, or release the hold.")
    }
}

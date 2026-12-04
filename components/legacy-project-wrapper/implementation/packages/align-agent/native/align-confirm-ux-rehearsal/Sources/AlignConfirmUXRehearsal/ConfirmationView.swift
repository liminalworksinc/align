#if os(macOS)
import SwiftUI

/// A view for fixed fixtures only. Neither action calls out to a host or dismisses a system prompt.
public struct ConfirmationRehearsalView: View {
    private let rehearsal: ConfirmationRehearsal
    @State private var outcome: ConfirmationRehearsal.Action?

    public init(example: RehearsalExample) {
        rehearsal = ConfirmationRehearsal(example: example)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(verbatim: ConfirmationRehearsal.warning)
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            Text(verbatim: rehearsal.title)
                .font(.title2)
                .accessibilityAddTraits(.isHeader)

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(ConfirmationRehearsal.Field.allCases, id: \.self) { field in
                        let value = rehearsal.value(for: field)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: field.rawValue).font(.headline)
                            Text(verbatim: value)
                        }
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(Text(verbatim: field.accessibilityLabel))
                        .accessibilityValue(Text(verbatim: value))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            if let outcome {
                Text(verbatim: outcome.outcomeMessage)
            } else {
                HStack {
                    Spacer()
                    ForEach(ConfirmationRehearsal.Action.allCases, id: \.self) { action in
                        if action == ConfirmationRehearsal.defaultAction {
                            actionButton(action).keyboardShortcut(.defaultAction)
                        } else {
                            actionButton(action)
                        }
                    }
                }
            }
        }
        .padding()
        .onExitCommand { choose(.cancel) }
    }

    private func actionButton(_ action: ConfirmationRehearsal.Action) -> some View {
        Button {
            choose(action)
        } label: {
            Text(verbatim: action.title)
        }
        .accessibilityLabel(Text(verbatim: action.title))
        .accessibilityHint(Text(verbatim: action.accessibilityHint))
    }

    private func choose(_ action: ConfirmationRehearsal.Action) {
        guard outcome == nil else { return }
        outcome = action
    }
}
#endif

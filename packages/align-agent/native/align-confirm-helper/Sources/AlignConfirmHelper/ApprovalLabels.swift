// Every word the approval window shows besides the statement itself, chosen from the challenge kind and the
// offered choices. Pure, so the self-test can check it. No AppKit here.

enum ApprovalButtonRole: Equatable {
    case approve(ApprovalChoice)
    case cancel
}

struct ApprovalButtonModel: Equatable {
    let role: ApprovalButtonRole
    let title: String
    /// The Return key presses this button.
    let isDefault: Bool
}

struct ApprovalWindowModel: Equatable {
    let title: String
    /// From right to left, the order macOS uses: the main action first, Cancel last.
    let buttons: [ApprovalButtonModel]
    /// Title of the control that reveals the exact content, or nil when the challenge has none.
    let detailButtonTitle: String?
    let hideDetailButtonTitle: String?
    let footer: String
    let waitingFooter: String
}

let approvalFooter = "Align will ask for your password or Touch ID to confirm."
let approvalWaitingFooter = "Waiting for your password or Touch ID."

func approvalTitle(for kind: ApprovalKind) -> String {
    switch kind {
    case .repoRule: return "Allow Align in this repository?"
    case .personRule: return "Allow requests with this person?"
    case .raiseLimit: return "Raise the spending limit?"
    case .scope: return "Allow changes outside the usual files?"
    case .enroll: return "Use this Mac to approve Align requests?"
    case .resume: return "Allow Align requests again?"
    case .relax: return "Loosen an Align safety setting?"
    }
}

func alwaysButtonTitle(for kind: ApprovalKind) -> String {
    switch kind {
    case .repoRule: return "Always for this repo"
    case .personRule: return "Always"
    case .raiseLimit: return "Raise limit"
    case .scope: return "Allow"
    case .enroll: return "Use this Mac"
    case .resume: return "Resume"
    case .relax: return "Allow"
    }
}

/// Completes the system sentence "Align is trying to ...". Names the action being confirmed.
func approvalReason(kind: ApprovalKind, choice: ApprovalChoice) -> String {
    switch (kind, choice) {
    case (.repoRule, .always): return "approve Align for this repository"
    case (.repoRule, .once): return "approve Align for this repository once"
    case (.personRule, .always): return "approve requests with this person"
    case (.personRule, .once): return "approve one request with this person"
    case (.raiseLimit, _): return "raise the spending limit"
    case (.scope, .always): return "approve changes outside the usual files"
    case (.scope, .once): return "approve changes outside the usual files once"
    case (.enroll, _): return "use this Mac to approve Align requests"
    case (.resume, _): return "allow Align requests again"
    case (.relax, _): return "loosen an Align safety setting"
    }
}

func approvalWindowModel(kind: ApprovalKind, choices: [ApprovalChoice], hasDetail: Bool) -> ApprovalWindowModel {
    var buttons: [ApprovalButtonModel] = []
    if choices.contains(.always) {
        buttons.append(ApprovalButtonModel(role: .approve(.always), title: alwaysButtonTitle(for: kind), isDefault: false))
    }
    if choices.contains(.once) {
        buttons.append(ApprovalButtonModel(role: .approve(.once), title: "Allow once", isDefault: false))
    }
    buttons.append(ApprovalButtonModel(role: .cancel, title: "Cancel", isDefault: false))
    return ApprovalWindowModel(title: approvalTitle(for: kind), buttons: buttons,
        detailButtonTitle: hasDetail ? "View exact content" : nil,
        hideDetailButtonTitle: hasDetail ? "Hide exact content" : nil,
        footer: approvalFooter, waitingFooter: approvalWaitingFooter)
}

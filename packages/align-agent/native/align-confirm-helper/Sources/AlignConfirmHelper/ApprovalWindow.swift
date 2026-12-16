import AppKit

// The one window a person sees. It shows the statement as inert plain text, offers the choices the challenge
// allows, and reports what the person did. It holds no key and builds no payload: confirming is a closure the
// caller supplies, which is where the system presence prompt is raised.

enum ApprovalOutcome {
    case decided(payload: String, signature: Data)
    case cancelled
    case timeout
    case unavailable(String)
}

/// When the window was put in front of the person, and when this program became the active one, in epoch
/// milliseconds. A value is nil until that happened. Both go out with the result, so the time a person waited for
/// the window can be read afterwards. They are not part of anything that is signed.
struct WindowTiming: Equatable {
    var shownAtMs: Int64?
    var activeAtMs: Int64?
}

/// A read-only, selectable plain text view inside a scroll view. The text is set as a plain string, so nothing in
/// it is treated as markup, a link or an attachment.
@MainActor private func makeTextScroll(font: NSFont, width: CGFloat, accessibilityLabel: String) -> (NSScrollView, NSTextView) {
    let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: width, height: 120))
    scroll.translatesAutoresizingMaskIntoConstraints = false
    scroll.hasVerticalScroller = true
    scroll.hasHorizontalScroller = false
    scroll.autohidesScrollers = true
    scroll.borderType = .bezelBorder
    scroll.drawsBackground = true

    let size = scroll.contentSize
    let text = NSTextView(frame: NSRect(origin: .zero, size: size))
    text.minSize = NSSize(width: 0, height: 0)
    text.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
    text.isVerticallyResizable = true
    text.isHorizontallyResizable = false
    text.autoresizingMask = [.width]
    text.textContainer?.containerSize = NSSize(width: size.width, height: CGFloat.greatestFiniteMagnitude)
    text.textContainer?.widthTracksTextView = true
    text.textContainerInset = NSSize(width: 6, height: 8)
    text.isRichText = false
    text.isEditable = false
    text.isSelectable = true
    text.importsGraphics = false
    text.allowsUndo = false
    text.usesFontPanel = false
    text.usesFindBar = false
    text.isAutomaticLinkDetectionEnabled = false
    text.isAutomaticDataDetectionEnabled = false
    text.displaysLinkToolTips = false
    text.linkTextAttributes = [:]
    text.font = font
    text.textColor = .labelColor
    text.backgroundColor = .textBackgroundColor
    text.setAccessibilityLabel(accessibilityLabel)
    scroll.documentView = text
    return (scroll, text)
}

/// Everything inside the approval window. Built on its own so its layout does not depend on a window.
@MainActor final class ApprovalContentView: NSView {
    static let contentWidth: CGFloat = 560
    private static let margin: CGFloat = 20
    private static let detailHeight: CGFloat = 200

    var onApprove: ((ApprovalChoice) -> Void)?
    var onCancel: (() -> Void)?
    /// Called after the exact content is shown or hidden, so the window can fit the new height.
    var onLayoutChange: (() -> Void)?

    let cancelButton: NSButton
    private let model: ApprovalWindowModel
    private let detail: String?
    private var approveButtons: [(NSButton, ApprovalChoice)] = []
    private var detailToggle: NSButton?
    private var detailScroll: NSScrollView?
    private var detailText: NSTextView?
    private var detailLoaded = false
    private let footerLabel: NSTextField

    init(model: ApprovalWindowModel, statement: String, detail: String?) {
        self.model = model
        self.detail = detail
        cancelButton = NSButton(title: "Cancel", target: nil, action: nil)
        footerLabel = NSTextField(labelWithString: model.footer)
        super.init(frame: NSRect(x: 0, y: 0, width: Self.contentWidth, height: 400))

        let inner = Self.contentWidth - 2 * Self.margin
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.distribution = .fill
        stack.spacing = 12
        stack.edgeInsets = NSEdgeInsets(top: Self.margin, left: Self.margin, bottom: 16, right: Self.margin)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: topAnchor),
            stack.leadingAnchor.constraint(equalTo: leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: bottomAnchor),
            stack.widthAnchor.constraint(equalToConstant: Self.contentWidth),
        ])

        let title = NSTextField(wrappingLabelWithString: model.title)
        title.font = .boldSystemFont(ofSize: 15)
        title.isSelectable = false
        title.setAccessibilityRole(.staticText)
        stack.addArrangedSubview(title)
        title.widthAnchor.constraint(equalToConstant: inner).isActive = true

        let (statementScroll, statementText) = makeTextScroll(font: .systemFont(ofSize: NSFont.systemFontSize),
            width: inner, accessibilityLabel: "What you are approving")
        statementText.string = statement
        // A little space after each line of the statement, so a wrapped line does not read as two lines.
        // This changes spacing only. The text stays the exact plain string.
        let spaced = NSMutableParagraphStyle()
        spaced.paragraphSpacing = 5
        statementText.defaultParagraphStyle = spaced
        statementText.textStorage?.addAttribute(.paragraphStyle, value: spaced,
                                                range: NSRange(location: 0, length: (statement as NSString).length))
        stack.addArrangedSubview(statementScroll)
        statementScroll.widthAnchor.constraint(equalToConstant: inner).isActive = true
        statementScroll.heightAnchor.constraint(equalToConstant: Self.statementHeight(statementText)).isActive = true

        if detail != nil, let showTitle = model.detailButtonTitle {
            let toggle = NSButton(title: showTitle, target: self, action: #selector(toggleDetail(_:)))
            toggle.bezelStyle = .rounded
            toggle.controlSize = .small
            toggle.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
            toggle.setAccessibilityLabel(showTitle)
            stack.addArrangedSubview(toggle)
            detailToggle = toggle

            let (scroll, text) = makeTextScroll(
                font: .monospacedSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular),
                width: inner, accessibilityLabel: "Exact content")
            text.layoutManager?.allowsNonContiguousLayout = true
            stack.addArrangedSubview(scroll)
            scroll.widthAnchor.constraint(equalToConstant: inner).isActive = true
            scroll.heightAnchor.constraint(equalToConstant: Self.detailHeight).isActive = true
            scroll.isHidden = true
            detailScroll = scroll
            detailText = text
        }

        // Laid out left to right as Cancel, Allow once, then the main action, which is the macOS order.
        let spacer = NSView()
        spacer.translatesAutoresizingMaskIntoConstraints = false
        spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        spacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        var rowViews: [NSView] = [spacer]
        for button in model.buttons.reversed() {
            let view: NSButton
            switch button.role {
            case .cancel:
                view = cancelButton
                view.title = button.title
                view.target = self
                view.action = #selector(cancelPressed(_:))
                view.keyEquivalent = "\u{1b}"
            case .approve(let choice):
                view = NSButton(title: button.title, target: self, action: #selector(approvePressed(_:)))
                view.tag = approveButtons.count
                approveButtons.append((view, choice))
                if button.isDefault && choice != .always { view.keyEquivalent = "\r" }
            }
            view.bezelStyle = .rounded
            view.setContentHuggingPriority(.required, for: .horizontal)
            view.setContentCompressionResistancePriority(.required, for: .horizontal)
            view.widthAnchor.constraint(greaterThanOrEqualToConstant: 84).isActive = true
            view.setAccessibilityLabel(button.title)
            rowViews.append(view)
        }
        let row = NSStackView(views: rowViews)
        row.orientation = .horizontal
        row.alignment = .centerY
        row.distribution = .fill
        row.spacing = 12
        stack.addArrangedSubview(row)
        row.widthAnchor.constraint(equalToConstant: inner).isActive = true

        footerLabel.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        footerLabel.textColor = .secondaryLabelColor
        footerLabel.lineBreakMode = .byTruncatingTail
        stack.addArrangedSubview(footerLabel)
        footerLabel.widthAnchor.constraint(equalToConstant: inner).isActive = true
    }

    @available(*, unavailable) required init?(coder: NSCoder) {
        fatalError("ApprovalContentView is built in code only.")
    }

    /// Tall enough to show a short statement whole, and never taller than a comfortable window.
    private static func statementHeight(_ text: NSTextView) -> CGFloat {
        guard let container = text.textContainer, let layout = text.layoutManager else { return 220 }
        layout.ensureLayout(for: container)
        let needed = layout.usedRect(for: container).height + 2 * text.textContainerInset.height + 4
        return min(max(needed.rounded(.up), 120), 340)
    }

    /// While the system prompt is showing, the choices are fixed. Cancel stays available.
    func setConfirming(_ confirming: Bool) {
        for (button, _) in approveButtons { button.isEnabled = !confirming }
        footerLabel.stringValue = confirming ? model.waitingFooter : model.footer
    }

    var isDetailVisible: Bool { detailScroll.map { !$0.isHidden } ?? false }

    @objc private func approvePressed(_ sender: NSButton) {
        guard approveButtons.indices.contains(sender.tag) else { return }
        onApprove?(approveButtons[sender.tag].1)
    }

    @objc private func cancelPressed(_ sender: NSButton) {
        onCancel?()
    }

    @objc func toggleDetail(_ sender: Any?) {
        guard let scroll = detailScroll, let text = detailText, let toggle = detailToggle, let detail = detail else { return }
        if !detailLoaded {
            // Loaded on first use, so a large exact content costs nothing unless the person asks to see it.
            text.string = detail
            detailLoaded = true
        }
        scroll.isHidden.toggle()
        let title = (scroll.isHidden ? model.detailButtonTitle : model.hideDetailButtonTitle) ?? toggle.title
        toggle.title = title
        toggle.setAccessibilityLabel(title)
        onLayoutChange?()
    }
}

@MainActor final class ApprovalWindowController: NSObject, NSWindowDelegate {
    private let expiresAtMs: Int64
    private let nowMs: () -> Int64
    private let confirm: @Sendable (ApprovalChoice) -> PresenceConfirmation.Result
    private let abandonConfirm: @Sendable () -> Void
    private let content: ApprovalContentView
    private let window: NSWindow
    private var outcome: ApprovalOutcome?
    private var confirming = false
    private var expiryTimer: Timer?
    private(set) var timing = WindowTiming()

    init(challenge: ApprovalChallenge, model: ApprovalWindowModel, nowMs: @escaping () -> Int64,
         confirm: @escaping @Sendable (ApprovalChoice) -> PresenceConfirmation.Result,
         abandonConfirm: @escaping @Sendable () -> Void) {
        expiresAtMs = challenge.expiresAt
        self.nowMs = nowMs
        self.confirm = confirm
        self.abandonConfirm = abandonConfirm
        content = ApprovalContentView(model: model, statement: challenge.statement, detail: challenge.detail)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: ApprovalContentView.contentWidth, height: 400),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        super.init()
    }

    /// Show the window and wait for the person. Returns once they decide, cancel, or the challenge expires.
    func run() -> ApprovalOutcome {
        let app = NSApplication.shared
        guard app.setActivationPolicy(.accessory) else { return .unavailable("no_window_session") }
        app.mainMenu = Self.makeMenu()

        content.onApprove = { [weak self] choice in self?.approve(choice) }
        content.onCancel = { [weak self] in self?.cancel() }
        content.onLayoutChange = { [weak self] in self?.fitWindowToContent() }

        window.title = "Align"
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.level = .floating
        window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        window.delegate = self
        window.contentView = content
        window.setContentSize(content.fittingSize)
        window.center()
        window.initialFirstResponder = content.cancelButton

        // The wall clock is checked twice a second, so sleep or a clock change cannot stretch the deadline.
        let timer = Timer(timeInterval: 0.5, target: self, selector: #selector(checkExpiry(_:)), userInfo: nil, repeats: true)
        timer.tolerance = 0.1
        RunLoop.main.add(timer, forMode: .common)
        expiryTimer = timer

        NotificationCenter.default.addObserver(self, selector: #selector(becameActive(_:)),
                                               name: NSApplication.didBecomeActiveNotification, object: nil)
        // Show the floating window visibly without hijacking keyboard focus from whatever the person is typing in.
        window.orderFrontRegardless()
        timing.shownAtMs = nowMs()
        if app.isActive { noteActive() }
        if nowMs() >= expiresAtMs { return finishBeforeRun(.timeout) }
        app.run()
        return outcome ?? .cancelled
    }

    @objc private func becameActive(_ notification: Notification) {
        noteActive()
    }

    private func noteActive() {
        if timing.activeAtMs == nil { timing.activeAtMs = nowMs() }
    }

    private static func makeMenu() -> NSMenu {
        // An accessory app shows no menu bar. The menu exists so that Command-C, Command-A and Command-W work.
        let main = NSMenu()
        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu
        main.addItem(windowItem)
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        main.addItem(editItem)
        return main
    }

    private func fitWindowToContent() {
        // fittingSize comes from the constraints alone, so the window is resized before the next layout pass.
        var frame = window.frameRect(forContentRect: NSRect(origin: .zero, size: content.fittingSize))
        frame.origin.x = window.frame.origin.x
        frame.origin.y = window.frame.maxY - frame.height // Keep the title bar where it is.
        window.setFrame(frame, display: true)
    }

    private func approve(_ choice: ApprovalChoice) {
        guard outcome == nil, !confirming else { return }
        guard nowMs() < expiresAtMs else { return finish(.timeout) }
        confirming = true
        content.setConfirming(true)
        // The system prompt must never sit behind this window.
        window.level = .normal
        let confirm = self.confirm
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let result = confirm(choice)
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self?.confirmed(result) }
            }
        }
    }

    private func confirmed(_ result: PresenceConfirmation.Result) {
        guard outcome == nil else { return }
        switch result {
        case .signed(let payload, let signature):
            finish(nowMs() < expiresAtMs ? .decided(payload: payload, signature: signature) : .timeout)
        case .cancelled:
            finish(.cancelled)
        case .failed(let reason):
            finish(.unavailable(reason))
        }
    }

    private func cancel() {
        guard outcome == nil else { return }
        if confirming { abandonConfirm() }
        finish(.cancelled)
    }

    @objc private func checkExpiry(_ timer: Timer) {
        guard outcome == nil, nowMs() >= expiresAtMs else { return }
        if confirming { abandonConfirm() }
        finish(.timeout)
    }

    private func finishBeforeRun(_ result: ApprovalOutcome) -> ApprovalOutcome {
        outcome = result
        expiryTimer?.invalidate()
        window.orderOut(nil)
        return result
    }

    private func finish(_ result: ApprovalOutcome) {
        guard outcome == nil else { return }
        outcome = result
        expiryTimer?.invalidate()
        window.orderOut(nil)
        let app = NSApplication.shared
        app.stop(nil)
        // stop() takes effect after the next event, so post one in case this was called from a timer.
        if let wake = NSEvent.otherEvent(with: .applicationDefined, location: .zero, modifierFlags: [], timestamp: 0,
                                         windowNumber: 0, context: nil, subtype: 0, data1: 0, data2: 0) {
            app.postEvent(wake, atStart: true)
        }
    }

    // Closing the window is the same as Cancel.
    func windowWillClose(_ notification: Notification) {
        cancel()
    }
}

/// Show the approval window for one validated challenge. Returns what the person did, and when the window was shown.
@MainActor func runApprovalWindow(challenge: ApprovalChallenge, model: ApprovalWindowModel, nowMs: @escaping () -> Int64,
                                  confirm: @escaping @Sendable (ApprovalChoice) -> PresenceConfirmation.Result,
                                  abandonConfirm: @escaping @Sendable () -> Void) -> (outcome: ApprovalOutcome, timing: WindowTiming) {
    let controller = ApprovalWindowController(challenge: challenge, model: model, nowMs: nowMs, confirm: confirm,
                                              abandonConfirm: abandonConfirm)
    let outcome = controller.run()
    return (outcome, controller.timing)
}

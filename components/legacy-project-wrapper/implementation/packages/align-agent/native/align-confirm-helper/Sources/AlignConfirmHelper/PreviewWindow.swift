import AppKit

/// Deliberately non-authorizing. No approval control and no signing/receipt path.
@MainActor func showPreview(_ preview: Preview) throws {
    let app = NSApplication.shared
    guard app.setActivationPolicy(.regular) else { throw Rejected.input }
    app.finishLaunching()

    let alert = NSAlert()
    alert.alertStyle = .informational
    alert.messageText = "Align confirmation preview (synthetic only)"
    alert.informativeText = "Preview only. This window cannot approve, start, or send anything."

    let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 440, height: 300))
    scroll.hasVerticalScroller = true
    scroll.setAccessibilityLabel("Synthetic confirmation details")
    let text = NSTextView(frame: NSRect(origin: .zero, size: scroll.contentSize))
    text.string = preview.text
    text.font = .systemFont(ofSize: NSFont.systemFontSize)
    text.textContainerInset = NSSize(width: 6, height: 6)
    text.textContainer?.widthTracksTextView = true
    text.isRichText = false
    text.isEditable = false
    text.isSelectable = true
    text.isVerticallyResizable = true
    text.maxSize = NSSize(width: scroll.contentSize.width, height: .greatestFiniteMagnitude)
    text.autoresizingMask = [.width]
    text.setAccessibilityLabel("Confirmation details: From, To, Scope, Limits, Destination and retention, What happens next")
    scroll.documentView = text
    alert.accessoryView = scroll

    let cancel = alert.addButton(withTitle: "Cancel")
    cancel.keyEquivalent = "\r" // The only choice and the default (Escape also cancels the alert).
    cancel.setAccessibilityLabel("Cancel preview; no authority changes")
    alert.window.initialFirstResponder = cancel
    app.activate(ignoringOtherApps: true)
    _ = alert.runModal()
}

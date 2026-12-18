import AppKit
import SwiftUI

struct ComposerEditor: NSViewRepresentable {
    @Binding var text: String
    let send: () -> Void
    let focus: (Bool) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSTextView {
        let view = Editor()
        view.delegate = context.coordinator
        view.string = text
        view.isRichText = false
        view.importsGraphics = false
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.font = .systemFont(ofSize: 13)
        view.textColor = .labelColor
        view.insertionPointColor = .labelColor
        view.drawsBackground = false
        view.textContainerInset = NSSize(width: 0, height: 1)
        view.textContainer?.lineFragmentPadding = 0
        view.setAccessibilityLabel("Enviar mensagem")
        view.onFocus = focus
        return view
    }

    func updateNSView(_ view: NSTextView, context: Context) {
        context.coordinator.parent = self
        if view.string != text { view.string = text }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, let container = nsView.textContainer,
              let manager = nsView.layoutManager else { return nil }
        container.containerSize = NSSize(width: width, height: .greatestFiniteMagnitude)
        manager.ensureLayout(for: container)
        return CGSize(width: width, height: min(110, max(18, ceil(manager.usedRect(for: container).height) + 2)))
    }

    final class Editor: NSTextView {
        var onFocus: ((Bool) -> Void)?
        override var needsPanelToBecomeKey: Bool { true }
        override func becomeFirstResponder() -> Bool {
            let result = super.becomeFirstResponder()
            if result { onFocus?(true) }
            return result
        }
        override func resignFirstResponder() -> Bool {
            let result = super.resignFirstResponder()
            if result { onFocus?(false) }
            return result
        }
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: ComposerEditor
        init(_ parent: ComposerEditor) { self.parent = parent }

        func textDidChange(_ notification: Notification) {
            guard let view = notification.object as? NSTextView else { return }
            parent.text = view.string
            view.invalidateIntrinsicContentSize()
        }

        func textView(_ textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            if selector == #selector(NSResponder.insertNewlineIgnoringFieldEditor(_:))
                || (selector == #selector(NSResponder.insertNewline(_:))
                    && NSApp.currentEvent?.modifierFlags.contains(.shift) == true) {
                textView.insertNewline(nil)
                return true
            }
            if selector == #selector(NSResponder.insertNewline(_:)) {
                parent.send()
                return true
            }
            return false
        }
    }
}

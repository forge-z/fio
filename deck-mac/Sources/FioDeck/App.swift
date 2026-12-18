import AppKit
import Carbon
import SwiftUI

@main
enum FioDeckApp {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = DeckAppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        withExtendedLifetime(delegate) { app.run() }
    }
}

enum Shortcut: Int, CaseIterable, Identifiable {
    case optionCommandF, controlOptionF, optionCommandD

    var id: Int { rawValue }
    var label: String {
        switch self {
        case .optionCommandF: "⌥⌘F"
        case .controlOptionF: "⌃⌥F"
        case .optionCommandD: "⌥⌘D"
        }
    }
    var key: UInt32 { UInt32(self == .optionCommandD ? kVK_ANSI_D : kVK_ANSI_F) }
    var modifiers: UInt32 { UInt32(optionKey | (self == .controlOptionF ? controlKey : cmdKey)) }
}

final class DeckPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

final class DeckHostingView<T: View>: NSHostingView<T> {
    override var needsPanelToBecomeKey: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

@MainActor final class DeckAppDelegate: NSObject, NSApplicationDelegate {
    private var model: DeckModel!
    private var item: NSStatusItem!
    private var panel: DeckPanel!
    private var handler: EventHandlerRef?
    private var shortcutRef: EventHotKeyRef?
    private var escapeRef: EventHotKeyRef?
    private let defaultsKey = "panelShortcut"
    private var shortcut: Shortcut { Shortcut(rawValue: UserDefaults.standard.integer(forKey: defaultsKey)) ?? .optionCommandF }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installEditMenu()
        model = DeckModel()
        panel = DeckPanel(contentRect: NSRect(x: 0, y: 0, width: 360, height: 410),
                          styleMask: [.borderless, .nonactivatingPanel],
                          backing: .buffered, defer: false)
        panel.title = "Fio Deck"
        panel.level = .floating
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.appearance = NSAppearance(named: .darkAqua)
        let host = DeckHostingView(rootView: DeckView(model: model, dismiss: { [weak self] in self?.hide() },
                                                     resize: { [weak self] height in self?.resize(height) }))
        host.sizingOptions = []
        panel.contentView = host

        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = NSImage(systemSymbolName: "rectangle.stack.fill", accessibilityDescription: "Fio Deck")
        item.button?.toolTip = "Fio Deck"
        item.button?.target = self
        item.button?.action = #selector(statusClick(_:))
        item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])

        var event = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetEventDispatcherTarget(), { _, event, context in
            guard let context else { return OSStatus(eventNotHandledErr) }
            var hotKey = EventHotKeyID()
            let status = GetEventParameter(event, EventParamName(kEventParamDirectObject),
                                           EventParamType(typeEventHotKeyID), nil,
                                           MemoryLayout<EventHotKeyID>.size, nil, &hotKey)
            guard status == noErr, hotKey.signature == 0x46494F44 else { return OSStatus(eventNotHandledErr) }
            let app = Unmanaged<DeckAppDelegate>.fromOpaque(context).takeUnretainedValue()
            MainActor.assumeIsolated {
                if hotKey.id == 2 { app.hide() } else { app.toggle() }
            }
            return noErr
        }, 1, &event, Unmanaged.passUnretained(self).toOpaque(), &handler)
        if !register(shortcut) { model.error = "O atalho \(shortcut.label) já está em uso." }
        show()
    }

    private func installEditMenu() {
        let main = NSMenu()
        let editItem = NSMenuItem()
        let edit = NSMenu(title: "Editar")
        for (title, action, key) in [
            ("Recortar", #selector(NSText.cut(_:)), "x"),
            ("Copiar", #selector(NSText.copy(_:)), "c"),
            ("Colar", #selector(NSText.paste(_:)), "v"),
            ("Selecionar tudo", #selector(NSText.selectAll(_:)), "a"),
        ] {
            edit.addItem(withTitle: title, action: action, keyEquivalent: key)
        }
        main.addItem(editItem)
        main.setSubmenu(edit, for: editItem)
        NSApp.mainMenu = main
    }

    private func register(_ shortcut: Shortcut) -> Bool {
        if let shortcutRef { UnregisterEventHotKey(shortcutRef); self.shortcutRef = nil }
        return RegisterEventHotKey(shortcut.key, shortcut.modifiers,
                                   EventHotKeyID(signature: 0x46494F44, id: 1),
                                   GetEventDispatcherTarget(), 0, &shortcutRef) == noErr
    }

    @objc private func statusClick(_ sender: NSStatusBarButton) {
        guard NSApp.currentEvent?.type == .rightMouseUp else { toggle(); return }
        let menu = NSMenu()
        menu.addItem(withTitle: "Mostrar Fio Deck", action: #selector(show), keyEquivalent: "").target = self
        let sub = NSMenu()
        for option in Shortcut.allCases {
            let entry = sub.addItem(withTitle: option.label, action: #selector(changeShortcut(_:)), keyEquivalent: "")
            entry.target = self
            entry.tag = option.rawValue
            entry.state = option == shortcut ? .on : .off
        }
        let settings = menu.addItem(withTitle: "Atalho global", action: nil, keyEquivalent: "")
        menu.setSubmenu(sub, for: settings)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Sair do Fio Deck", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q").target = NSApp
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: sender.bounds.minY), in: sender)
    }

    @objc private func changeShortcut(_ sender: NSMenuItem) {
        guard let choice = Shortcut(rawValue: sender.tag), choice != shortcut else { return }
        if register(choice) {
            UserDefaults.standard.set(choice.rawValue, forKey: defaultsKey)
        } else {
            _ = register(shortcut)
            model.error = "O atalho \(choice.label) já está em uso."
            show()
        }
    }

    private func toggle() { if panel.isVisible { hide() } else { show() } }

    @objc private func show() {
        guard !panel.isVisible else { return }
        if let button = item.button, let window = button.window, let screen = window.screen {
            let anchor = window.convertToScreen(button.convert(button.bounds, to: nil))
            let visible = screen.visibleFrame
            let x = min(max(anchor.midX - panel.frame.width / 2, visible.minX + 8),
                        visible.maxX - panel.frame.width - 8)
            panel.setFrameTopLeftPoint(NSPoint(x: x, y: anchor.minY - 7))
        } else { panel.center() }
        panel.orderFrontRegardless()
        RegisterEventHotKey(UInt32(kVK_Escape), 0, EventHotKeyID(signature: 0x46494F44, id: 2),
                            GetEventDispatcherTarget(), 0, &escapeRef)
    }

    private func hide() {
        panel.orderOut(nil)
        if let escapeRef { UnregisterEventHotKey(escapeRef); self.escapeRef = nil }
    }

    private func resize(_ height: CGFloat) {
        var frame = panel.frame
        guard frame.height != height else { return }
        frame.origin.y += frame.height - height
        frame.size.height = height
        panel.setFrame(frame, display: true, animate: false)
    }
}

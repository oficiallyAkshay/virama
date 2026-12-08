import AppKit
import SwiftUI
import TrashPandaCore
import ViramaCore
import ViramaViews

/// The borderless panel that shows a notice for 4 seconds and takes no focus.
@MainActor
final class Overlay {
    private var panel: NSPanel?
    private var closing: Task<Void, Never>?

    func show(_ notice: Notice) {
        guard let screen = NSScreen.screens.first else { return }
        let f = screen.frame
        let shape = ScreenShape(x: f.minX, y: f.minY, width: f.width, height: f.height, safeAreaTop: screen.safeAreaInsets.top,
                                auxLeftWidth: screen.auxiliaryTopLeftArea.map { Double($0.width) },
                                auxRightWidth: screen.auxiliaryTopRightArea.map { Double($0.width) })
        var island = false
        var centerX = 0.0
        if case .island(let x, _, _) = Placement.make(screen: shape) {
            island = true
            centerX = x
        }
        close()
        let host = NSHostingView(rootView: NoticeView(notice: notice, logo: Art.load().logo, island: island))
        let size = host.fittingSize
        let origin = island ? NSPoint(x: centerX - size.width / 2, y: f.maxY - size.height)
            : NSPoint(x: f.maxX - size.width - 70, y: screen.visibleFrame.maxY - size.height)
        let panel = NSPanel(contentRect: NSRect(origin: origin, size: size), styleMask: [.borderless, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        panel.contentView = host
        panel.isFloatingPanel = true
        panel.level = .statusBar
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        // It fades in and out; nothing slides, so Reduce Motion needs no other path.
        panel.alphaValue = 0
        panel.orderFrontRegardless()
        panel.animator().alphaValue = 1
        self.panel = panel
        closing = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            if !Task.isCancelled { self?.close() }
        }
    }

    private func close() {
        closing?.cancel()
        panel?.orderOut(nil)
        panel = nil
    }
}

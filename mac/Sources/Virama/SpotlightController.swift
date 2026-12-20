import AppKit
import ServiceManagement
import SwiftUI
import ViramaCore
import ViramaViews

/// Calls to the Spotlight helper, the launch daemon inside the app. Used by the app and by `Virama --spotlight-off`.
enum SpotlightClient {
    static var service: SMAppService { return SMAppService.daemon(plistName: Spotlight.plistName) }

    /// One call on a fresh connection. Replies once: with the helper's answer, or with why it could not be reached.
    static func call(_ body: @escaping (SpotlightHelping, @escaping ([String], String?) -> Void) -> Void) async -> ([String], String?) {
        return await withCheckedContinuation { continuation in
            let connection = NSXPCConnection(machServiceName: Spotlight.label, options: .privileged)
            connection.remoteObjectInterface = NSXPCInterface(with: SpotlightHelping.self)
            if let requirement = Spotlight.helperRequirement(team: Spotlight.ownTeam()) { connection.setCodeSigningRequirement(requirement) }
            let once = Once { (folders: [String], error: String?) in
                connection.invalidate()
                continuation.resume(returning: (folders, error))
            }
            connection.resume()
            let proxy = connection.remoteObjectProxyWithErrorHandler { error in
                once.fire([], "The helper did not answer: \(error.localizedDescription)")
            }
            guard let helper = proxy as? SpotlightHelping else { return once.fire([], "The helper did not answer") }
            body(helper) { folders, error in once.fire(folders, error) }
        }
    }

    /// Removes what the helper added, then the helper itself. Returns what went wrong, or nil.
    static func turnOff() async -> String? {
        var said: String?
        if service.status == .enabled {
            said = await call { helper, reply in helper.undo(reply: reply) }.1
        }
        do {
            if service.status != .notRegistered && service.status != .notFound { try await service.unregister() }
        } catch {
            said = said ?? error.localizedDescription
        }
        UserDefaults.standard.set(SpotlightStatus.Mode.off.rawValue, forKey: "spotlightMode")
        return said
    }
}

/// Calls its closure once, whichever side answers first.
final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    private let action: ([String], String?) -> Void
    init(_ action: @escaping ([String], String?) -> Void) { self.action = action }
    func fire(_ folders: [String], _ error: String?) {
        lock.lock()
        let first = !done
        done = true
        lock.unlock()
        if first { action(folders, error) }
    }
}

/// The sheet, the guide window beside Spotlight settings, and the hourly check.
@MainActor
final class SpotlightController: ObservableObject {
    @Published private(set) var step = SpotlightStep.choose
    @Published private(set) var status = SpotlightStatus(mode: .off, wanted: [], excluded: [])
    @Published private(set) var guideRows: [SpotlightGuide.Row] = []

    private unowned let model: AppModel
    private var sheet: NSWindow?
    private var guide: NSWindow?
    private var hourly: Timer?
    private var ticking: Timer?
    private var waiting: Task<Void, Never>?

    init(model: AppModel) {
        self.model = model
        let saved = UserDefaults.standard.string(forKey: "spotlightMode").flatMap(SpotlightStatus.Mode.init(rawValue:)) ?? .off
        status.mode = saved
        hourly = Timer.scheduledTimer(withTimeInterval: 3600, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.check() }
        }
        Task { await check() }
    }

    private var home: String { return Spotlight.FileFacts.live.realPath(model.home.path) ?? model.home.path }

    private func setMode(_ mode: SpotlightStatus.Mode) {
        status.mode = mode
        UserDefaults.standard.set(mode.rawValue, forKey: "spotlightMode")
    }

    /// The folders Virama would keep out of Spotlight, from `virama spotlight-folders`.
    private func folders() async -> [String] {
        guard let command = model.command else { return [] }
        let result = await Runner.run(Command.argv(["spotlight-folders"], command: command, config: model.configPath))
        guard result.status == 0, let list = try? JSONSerialization.jsonObject(with: Data(result.output.utf8)) as? [String] else { return [] }
        return list
    }

    /// Spotlight returns nothing from this folder: excluded, or never indexed. Needs no admin rights.
    nonisolated static func unindexed(_ folder: String) async -> Bool {
        let r = await Runner.run(["/usr/bin/mdfind", "-onlyin", folder, "-count", Spotlight.everyItem])
        return r.status == 0 && r.output.trimmingCharacters(in: .whitespacesAndNewlines) == "0"
    }

    // MARK: the sheet

    func open() {
        Task {
            status.wanted = await folders()
            step = .choose
            showSheet()
        }
    }

    private func showSheet() {
        if sheet == nil {
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 460, height: 420),
                                  styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .hidden
            window.title = Spotlight.name
            window.isReleasedWhenClosed = false
            window.isMovableByWindowBackground = true
            window.backgroundColor = .clear
            window.contentView = NSHostingView(rootView: SheetHost(controller: self, home: home))
            window.center()
            sheet = window
        }
        NSApp.activate(ignoringOtherApps: true)
        sheet?.makeKeyAndOrderFront(nil)
    }

    func act(_ action: SpotlightAction) {
        switch action {
        case .useHelper: useHelper()
        case .manual: manual()
        case .openLoginItems: SMAppService.openSystemSettingsLoginItems()
        case .notNow, .close:
            waiting?.cancel()
            sheet?.close()
        }
    }

    /// Registers the helper. macOS shows "Background Items Added" and the item waits for its switch in Login Items;
    /// turning it on asks for the password or Touch ID. Then the folders go to the helper.
    private func useHelper() {
        guide?.close()
        let service = SpotlightClient.service
        if service.status != .enabled {
            do {
                try service.register()
            } catch {
                if service.status != .requiresApproval {
                    step = .failed("macOS did not add the helper: \(error.localizedDescription)")
                    showSheet()
                    return
                }
            }
        }
        if service.status == .requiresApproval {
            step = .approve
            showSheet()
            SMAppService.openSystemSettingsLoginItems()
            waiting?.cancel()
            waiting = Task {
                // Ten minutes for the switch; the sheet stays open and says what to do.
                for _ in 0..<300 where !Task.isCancelled {
                    if SpotlightClient.service.status == .enabled { break }
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                }
                guard !Task.isCancelled else { return }
                if SpotlightClient.service.status == .enabled {
                    await self.addAndShow()
                } else {
                    self.step = .failed("The helper is still off in Login Items.")
                }
            }
            return
        }
        Task { await addAndShow() }
    }

    private func addAndShow() async {
        setMode(.helper)
        if let why = await addWithHelper() {
            step = .failed(why)
        } else {
            step = .done(status.summary)
        }
        showSheet()
    }

    /// Sends the folders, then reads Spotlight's own list back. Returns what went wrong, or nil.
    private func addWithHelper() async -> String? {
        if status.wanted.isEmpty { status.wanted = await folders() }
        let wanted = status.wanted
        let (_, addError) = await SpotlightClient.call { helper, reply in helper.add(wanted, reply: reply) }
        if let addError { return addError }
        let (list, listError) = await SpotlightClient.call { helper, reply in helper.list(reply: reply) }
        if let listError { return listError }
        status.excluded = Set(list)
        return nil
    }

    // MARK: the guided way: no password, no helper

    private func manual() {
        sheet?.close()
        setMode(.manual)
        NSWorkspace.shared.open(URL(string: Spotlight.settingsURL)!)
        Task {
            if status.wanted.isEmpty { status.wanted = await folders() }
            await tick()
            showGuide()
        }
        ticking?.invalidate()
        ticking = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.tick() }
        }
    }

    private func tick() async {
        var excluded = Set<String>()
        for folder in status.wanted {
            if await Self.unindexed(folder) { excluded.insert(folder) }
        }
        status.excluded = excluded
        guideRows = status.wanted.map { SpotlightGuide.Row(path: $0, shown: SpotlightStatus.short($0, home: home), done: excluded.contains($0)) }
    }

    private func showGuide() {
        if guide == nil {
            let window = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 320, height: 420), styleMask: [.titled, .closable, .utilityWindow, .fullSizeContentView],
                                 backing: .buffered, defer: false)
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .hidden
            window.title = "Folders to add"
            window.isReleasedWhenClosed = false
            window.isFloatingPanel = true
            window.backgroundColor = .clear
            window.contentView = NSHostingView(rootView: GuideHost(controller: self))
            // Beside System Settings, which opens in the middle: at the right edge of the screen.
            if let screen = NSScreen.main?.visibleFrame {
                window.setFrameTopLeftPoint(NSPoint(x: screen.maxX - 340, y: screen.maxY - 40))
            }
            guide = window
        }
        guide?.orderFrontRegardless()
    }

    func closeGuide() {
        ticking?.invalidate()
        guide?.close()
    }

    // MARK: each hour, and the switch

    /// With the helper: adds new code folders. The manual way: finds folders Spotlight still indexes.
    func check() async {
        guard status.mode != .off else { return }
        status.wanted = await folders()
        if status.mode == .helper {
            if SpotlightClient.service.status == .enabled { _ = await addWithHelper() }
        } else {
            await tick()
        }
    }

    func turnOff() {
        closeGuide()
        Task {
            if let said = await SpotlightClient.turnOff() {
                model.showFailure("Could not turn off the Spotlight helper.", said: said)
            }
            status = SpotlightStatus(mode: .off, wanted: [], excluded: [])
        }
    }
}

private struct SheetHost: View {
    @ObservedObject var controller: SpotlightController
    let home: String
    var body: some View {
        SpotlightSheet(step: controller.step, folders: controller.status.wanted.map { SpotlightStatus.short($0, home: home) }) { controller.act($0) }
            .padding(12)
    }
}

private struct GuideHost: View {
    @ObservedObject var controller: SpotlightController
    var body: some View {
        SpotlightGuide(rows: controller.guideRows) { controller.closeGuide() }.padding(10)
    }
}

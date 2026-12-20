import AppKit
import ServiceManagement
import SwiftUI
import TrashPandaCore
import ViramaCore
import ViramaViews

/// What the app knows, read from ~/.virama and ~/.trash-panda every 3 seconds. The app never writes the
/// engine's files: every change goes through the command, and the value is read back.
@MainActor
final class AppModel: ObservableObject {
    @Published var tab = PanelTab.load
    @Published var showSettings = false
    @Published private(set) var state = EngineState(reading: .notSetUp)
    @Published private(set) var trash = TrashState()
    @Published private(set) var settings = ViramaCore.Settings()
    @Published private(set) var startAtLogin = false
    @Published private(set) var failure: Failure?
    @Published private(set) var resuming: LoadPanel.Resuming?
    @Published private(set) var now = Date()
    @Published private(set) var iconImage = NSImage()
    @Published private(set) var icon = IconState.plain
    @Published private(set) var latest: String?

    let home = FileManager.default.homeDirectoryForCurrentUser
    var dir: URL { return home.appendingPathComponent(".virama") }
    var plist: URL { return home.appendingPathComponent("Library/LaunchAgents/dev.virama.plist") }

    private lazy var setup = SetupController(model: self)
    private(set) lazy var spotlight = SpotlightController(model: self)
    private let overlay = Overlay()
    private var timer: Timer?
    private var chain: Task<Void, Never>?
    private var lastNoticeAt = Date()
    private var settingsStamp: Date?
    private var retryAction: (() -> Void)?
    private let logTail = LogTail()

    var zone: TimeZone { return .current }

    var loadPanel: LoadPanel {
        return LoadPanel.make(state: state, now: now, zone: zone, latest: latest, resuming: resuming, trash: trash.history)
    }

    var diskPanel: DiskPanel {
        return DiskPanel.make(trash: trash, linked: settings.runTrashPanda, log: state.log, now: now, zone: zone)
    }

    /// live.json names the command; before the first reading, the one setup installed.
    var command: [String]? {
        if let c = state.live?.command { return c }
        guard let text = try? String(contentsOf: plist, encoding: .utf8) else { return nil }
        let strings = text.components(separatedBy: "<string>").dropFirst().compactMap { $0.components(separatedBy: "</string>").first }
        guard let i = strings.firstIndex(where: { $0.hasSuffix("virama.mjs") }), i > 0 else { return nil }
        return [strings[i - 1], strings[i]]
    }

    var configPath: String { return state.live?.config ?? dir.appendingPathComponent("config.json").path }

    // MARK: watching

    func start() {
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refresh() }
        }
        if state.reading == .notSetUp {
            Task { @MainActor in setup.open(at: .welcome) }
        }
        _ = spotlight
    }

    func refresh() {
        now = Date()
        state = EngineState.load(dir: dir, jobInstalled: FileManager.default.fileExists(atPath: plist.path), now: now, logTail: logTail)
        trash = TrashState.load(dir: home.appendingPathComponent(".trash-panda"))
        startAtLogin = SMAppService.mainApp.status == .enabled
        let engineLatest = UpdateInfo.load(dir: dir).latest
        if let engineLatest, let current = state.live?.version, isNewer(engineLatest, than: current) {
            latest = engineLatest
        } else if let appLatest = UserDefaults.standard.string(forKey: "appLatest"), isNewer(appLatest, than: appVersion) {
            latest = appLatest
        } else {
            latest = nil
        }
        drawIcon()
        if let notice = Notice.make(log: state.log, after: lastNoticeAt, live: state.live) { overlay.show(notice) }
        lastNoticeAt = state.log.last?.at ?? lastNoticeAt
        let stamp = (try? FileManager.default.attributesOfItem(atPath: configPath))?[.modificationDate] as? Date
        if stamp != settingsStamp {
            settingsStamp = stamp
            Task { await readSettings() }
        }
        // Its once-a-day limit holds; calling it here lets an app that runs for days check again.
        Task { await checkForAppUpdate() }
    }

    private func drawIcon() {
        let next = IconState.make(state: state, trash: trash, updateReady: latest != nil, now: now)
        if next == icon, iconImage.size.width > 0 { return }
        icon = next
        let renderer = ImageRenderer(content: MenuBarLabel(state: next))
        renderer.scale = NSScreen.main?.backingScaleFactor ?? 2
        if let image = renderer.nsImage {
            // A template follows the menu bar's colour; the black capsule keeps its own.
            image.isTemplate = !next.critical
            iconImage = image
        }
    }

    private func readSettings() async {
        guard let command else { return }
        let result = await Runner.run(Command.argv(["config"], command: command, config: configPath))
        if result.status == 0, let parsed = ViramaCore.Settings.parse(result.output) { settings = parsed }
    }

    // MARK: changes, one at a time, each through the command

    private func enqueue(_ work: @escaping @MainActor () async -> Void) {
        let previous = chain
        chain = Task {
            await previous?.value
            await work()
        }
    }

    /// Runs `virama <words>`; a failure shows what Virama said and offers to try again.
    func virama(_ steps: [[String]], what: String) {
        enqueue { [weak self] in
            guard let self, let command = self.command else { return }
            self.failure = nil
            for words in steps {
                let result = await Runner.run(Command.argv(words, command: command, config: self.configPath))
                if result.status != 0 {
                    self.failed(what, result.error) { self.virama(steps, what: what) }
                    break
                }
            }
            await self.readSettings()
            self.refresh()
        }
    }

    private func failed(_ what: String, _ said: String, retry: @escaping () -> Void) {
        let line = said.split(separator: "\n").last.map(String.init) ?? "No answer"
        failure = Failure(what: what, said: "Virama said: \"\(line)\".")
        retryAction = retry
    }

    func showFailure(_ what: String, said: String) {
        failed(what, said) {}
    }

    func retry() {
        failure = nil
        retryAction?()
    }

    func perform(_ action: PanelAction) {
        switch action {
        case .resumeAll: resumeAll()
        case .start: startEngine()
        case .turnOffWatchOnly: virama([Command.set("dryRun", false)], what: "Could not change that.")
        case .openLog: NSWorkspace.shared.open(dir.appendingPathComponent("log.jsonl"))
        }
    }

    /// One `virama resume` per held run, so the button names its progress and a run held by its cap stays held.
    private func resumeAll() {
        let total = state.paused.filter { $0.capKind == nil }.count
        guard total > 0 else { return }
        resuming = LoadPanel.Resuming(done: 0, of: total)
        enqueue { [weak self] in
            guard let self, let command = self.command else { return }
            for i in 0..<total {
                let result = await Runner.run(Command.argv(["resume"], command: command, config: self.configPath))
                if result.status != 0 {
                    self.failed("Could not resume.", result.error) { self.resumeAll() }
                    break
                }
                self.resuming = LoadPanel.Resuming(done: i + 1, of: total)
                self.refresh()
            }
            self.resuming = nil
            self.refresh()
        }
    }

    private func startEngine() {
        guard FileManager.default.fileExists(atPath: plist.path) else {
            setup.open(at: .welcome)
            return
        }
        enqueue { [weak self] in
            guard let self else { return }
            let domain = "gui/\(getuid())"
            _ = await Runner.run(["/bin/launchctl", "bootstrap", domain, self.plist.path])
            let result = await Runner.run(["/bin/launchctl", "kickstart", "-k", "\(domain)/dev.virama"])
            if result.status != 0 { self.failed("Could not start Virama.", result.error) { self.startEngine() } }
            self.refresh()
        }
    }

    func perform(_ action: DiskAction) {
        switch action {
        case .cleanNow:
            guard let command = trash.live?.command else { return }
            enqueue { [weak self] in
                guard let self else { return }
                self.failure = nil
                let result = await Runner.run(command + ["run"])
                if result.status != 0 { self.failed("Could not clean.", result.error) { self.perform(action) } }
                self.refresh()
            }
        case .add, .setUp:
            enqueue { [weak self] in
                guard let self else { return }
                if let said = await self.setUpTrashPanda() {
                    self.failed("Could not set up Trash Panda.", said) { self.perform(action) }
                }
                self.refresh()
            }
        case .useTogether:
            virama([Command.set("runTrashPanda", true)], what: "Could not link Trash Panda.")
        }
    }

    /// The engine carries Trash Panda; its own `setup` command does the rest. Returns what went wrong.
    func setUpTrashPanda() async -> String? {
        guard let command, command.count > 1 else { return "Virama is not installed yet" }
        let root = URL(fileURLWithPath: command[1]).deletingLastPathComponent().deletingLastPathComponent()
        let script = root.appendingPathComponent("node_modules/@oficiallyakshay/trash-panda/scripts/claude-leftovers-cleanup.mjs")
        let result = await Runner.run([command[0], script.path, "setup"])
        return result.status == 0 ? nil : result.error + result.output
    }

    func update() {
        if let latest, let current = state.live?.version, isNewer(latest, than: current),
           UpdateInfo.load(dir: dir).latest == latest {
            virama([["update"]], what: "Could not update.")
        } else {
            NSWorkspace.shared.open(URL(string: "https://github.com/oficiallyAkshay/virama/releases/latest/download/Virama.dmg")!)
        }
    }

    func change(_ change: SettingsChange) {
        let what = "Could not save that."
        switch change {
        case .marks(let high, let low): virama(Command.marks(high: high, low: low, from: settings), what: what)
        case .holdSec(let sec): virama([Command.set("holdSec", sec)], what: what)
        case .endOrphans(let on): virama([Command.set("endOrphans", on)], what: what)
        case .endLeftoverTests(let on): virama([Command.set("endLeftoverTests", on)], what: what)
        case .fileWatcher(let on): virama([Command.set("fseventsdRestart", on)], what: what)
        case .watchOnly(let on): virama([Command.set("dryRun", on)], what: what)
        case .autoUpdate(let on):
            UserDefaults.standard.set(on, forKey: "checkForUpdates")
            virama([Command.set("autoUpdate", on)], what: what)
        case .startAtLogin(let on): setStartAtLogin(on)
        case .spotlight(let on): if on { spotlight.open() } else { spotlight.turnOff() }
        case .helpers: setup.open(at: .helpers)
        case .quit: NSApp.terminate(nil)
        }
    }

    func setStartAtLogin(_ on: Bool) {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
        } catch {
            failed("Could not change start at login.", error.localizedDescription) { self.setStartAtLogin(on) }
        }
        startAtLogin = SMAppService.mainApp.status == .enabled
    }

    func openPanel() {
        // A MenuBarExtra has no call that opens it; pressing its status item does.
        for window in NSApp.windows {
            if let button = window.contentView?.subviews.compactMap({ $0 as? NSStatusBarButton }).first ?? (window.contentView as? NSStatusBarButton) {
                button.performClick(nil)
                return
            }
        }
    }

    var appVersion: String { return Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0" }

    /// With updates on, once a day: the newest release's tag.
    private func checkForAppUpdate() async {
        let defaults = UserDefaults.standard
        guard defaults.bool(forKey: "checkForUpdates"),
              Date().timeIntervalSince1970 - defaults.double(forKey: "appCheckedAt") > 86_400,
              let url = URL(string: "https://api.github.com/repos/oficiallyAkshay/virama/releases/latest") else { return }
        defaults.set(Date().timeIntervalSince1970, forKey: "appCheckedAt")
        guard let response = try? await URLSession.shared.data(from: url),
              let object = (try? JSONSerialization.jsonObject(with: response.0)) as? [String: Any],
              let tag = object["tag_name"] as? String else { return }
        defaults.set(String(tag.drop(while: { $0 == "v" })), forKey: "appLatest")
    }
}

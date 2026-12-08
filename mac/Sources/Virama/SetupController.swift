import AppKit
import SwiftUI
import ViramaCore
import ViramaViews

/// The setup window and what its last button does.
@MainActor
final class SetupController: ObservableObject {
    @Published var page = SetupPage.welcome
    @Published var choices = SetupChoices()
    @Published var busy = false
    @Published var error: String?

    private unowned let model: AppModel
    private var window: NSWindow?
    private var node: String?

    init(model: AppModel) {
        self.model = model
        choices.helpers = Helper.found(home: model.home) { FileManager.default.fileExists(atPath: $0) }
    }

    func open(at page: SetupPage) {
        self.page = page
        error = nil
        if window == nil {
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 448),
                                  styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView], backing: .buffered, defer: false)
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .hidden
            window.title = "Virama setup"
            window.isReleasedWhenClosed = false
            window.contentView = NSHostingView(rootView: SetupWindow(controller: self))
            window.center()
            self.window = window
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }

    func step(_ step: SetupStep) {
        switch step {
        case .next:
            if page == .welcome {
                Task { await checkNode() }
            } else {
                move(1)
            }
        case .back: move(-1)
        case .choose(let yes):
            switch page {
            case .trashPanda: choices.trashPanda = yes
            case .fileWatcher: choices.fileWatcher = yes
            case .updates: choices.updates = yes
            case .counts: choices.counts = yes
            default: break
            }
            move(1)
        case .toggle(let helper):
            if choices.helpers.contains(helper) { choices.helpers.remove(helper) } else { choices.helpers.insert(helper) }
        case .startAtLogin(let on): choices.startAtLogin = on
        case .start: Task { await install() }
        case .openPanel:
            window?.close()
            model.openPanel()
        case .getNode: NSWorkspace.shared.open(URL(string: "https://nodejs.org/en/download")!)
        case .tryNode: Task { await checkNode() }
        }
    }

    private func move(_ by: Int) {
        error = nil
        if let next = SetupPage(rawValue: page.rawValue + by) {
            withAnimation(Motion.fade) { page = next }
        }
    }

    private func checkNode() async {
        let nvm = (try? FileManager.default.contentsOfDirectory(atPath: model.home.appendingPathComponent(".nvm/versions/node").path)) ?? []
        node = nil
        for path in Setup.nodeCandidates(home: model.home, nvmVersions: nvm) where FileManager.default.isExecutableFile(atPath: path) {
            let result = await Runner.run([path, "-p", "process.versions.node"])
            if result.status == 0, Setup.goodNode(result.output) {
                node = path
                break
            }
        }
        withAnimation(Motion.fade) { page = node == nil ? .needsNode : .helpers }
    }

    /// Put the engine in place, save the choices through the command, and load the always-on job.
    private func install() async {
        if node == nil { await checkNode() }
        guard let node else { return }
        page = .ready
        busy = true
        defer { busy = false }
        if let problem = await installSteps(node: node) {
            error = problem
            return
        }
        UserDefaults.standard.set(choices.updates, forKey: "checkForUpdates")
        model.setStartAtLogin(choices.startAtLogin)
        withAnimation(Motion.fade) { page = .on }
        model.refresh()
    }

    private func installSteps(node: String) async -> String? {
        let files = FileManager.default
        let installed = model.dir.appendingPathComponent("app")
        // An engine already running stays; its own update keeps it current.
        var existing = model.command
        if existing == nil || !files.fileExists(atPath: existing![1]) {
            guard let bundled = Bundle.main.resourceURL?.appendingPathComponent("engine"), files.fileExists(atPath: bundled.path) else {
                return "This copy of Virama holds no engine. Download it again."
            }
            do {
                try files.createDirectory(at: model.dir, withIntermediateDirectories: true)
                if files.fileExists(atPath: installed.path) { try files.removeItem(at: installed) }
                try files.copyItem(at: bundled, to: installed)
            } catch {
                return "Could not copy Virama: \(error.localizedDescription)"
            }
            existing = [node, installed.appendingPathComponent("bin/virama.mjs").path]
        }
        guard let command = existing else { return "Virama is not installed" }
        let root = URL(fileURLWithPath: command[1]).deletingLastPathComponent().deletingLastPathComponent()
        let config = model.configPath
        let examples = Helper.allCases.filter { choices.helpers.contains($0) }.compactMap {
            try? Data(contentsOf: root.appendingPathComponent("examples/\($0.example)"))
        }
        for words in Setup.writes(choices, examples: examples, node: node) {
            let result = await Runner.run(Command.argv(words, command: command, config: config))
            if result.status != 0 { return "Virama said: \(result.error)" }
        }
        var agent = ["install-agent"]
        var environment: [String: String] = [:]
        if choices.fileWatcher, let askpass = writeAskpass() {
            agent.append("--fseventsd-restart")
            // With no terminal, sudo asks through this helper, once.
            environment["SUDO_ASKPASS"] = askpass.path
        }
        let result = await Runner.run(Command.argv(agent, command: command, config: config), environment: environment)
        if result.status != 0 { return "Virama said: \(result.error)" }
        let domain = "gui/\(getuid())"
        _ = await Runner.run(["/bin/launchctl", "bootout", "\(domain)/dev.virama"])
        let loaded = await Runner.run(["/bin/launchctl", "bootstrap", domain, model.plist.path])
        if loaded.status != 0 { return "macOS did not load Virama: \(loaded.error)" }
        if choices.trashPanda, model.trash.live == nil {
            let trashScript = root.appendingPathComponent("node_modules/@oficiallyakshay/trash-panda/scripts/claude-leftovers-cleanup.mjs")
            let set = await Runner.run([node, trashScript.path, "setup"])
            if set.status != 0 { return "Trash Panda did not set up: \(set.error)" }
        }
        return nil
    }

    private func writeAskpass() -> URL? {
        let url = model.dir.appendingPathComponent("askpass.sh")
        let script = """
        #!/bin/sh
        exec /usr/bin/osascript -e 'display dialog "Virama asks for your password once, to restart the file watcher." default answer "" with title "Virama" with hidden answer' -e 'text returned of result'

        """
        do {
            try script.write(to: url, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
            return url
        } catch {
            return nil
        }
    }
}

struct SetupWindow: View {
    @ObservedObject var controller: SetupController

    var body: some View {
        SetupView(page: controller.page, choices: controller.choices, art: Art.load(), busy: controller.busy,
                  error: controller.error) { controller.step($0) }
            .padding(.top, 28)
            .background(.regularMaterial)
            .ignoresSafeArea()
    }
}

/// The pictures in the bundle.
enum Art {
    static func load() -> SetupArt {
        func image(_ name: String) -> Image? {
            guard let url = Bundle.main.resourceURL?.appendingPathComponent("art/\(name)"), let ns = NSImage(contentsOf: url) else { return nil }
            return Image(nsImage: ns)
        }
        return SetupArt(claude: image("claude.svg"), cursor: image("cursor.svg"), logo: image("logo.png"))
    }
}

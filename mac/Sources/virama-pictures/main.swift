import AppKit
import SwiftUI
import TrashPandaCore
import ViramaCore
import ViramaViews

// virama-pictures <art dir> <out dir>
// Renders every setup page and the panel's states to PNG, from sample records, with ImageRenderer at scale 2.
// Glass and materials can draw blank offscreen, so the pictures use a plain fill. Art is mac/design's.

let zone = TimeZone(identifier: "UTC")!
let now = ISO8601DateFormatter().date(from: "2026-12-06T18:08:00Z")!
func ago(_ seconds: Double) -> Date { return now.addingTimeInterval(-seconds) }
func stamp(_ seconds: Double) -> String { return ISO8601DateFormatter().string(from: ago(seconds)) }

func logLines(_ lines: [(Double, String)]) -> [LogLine] {
    return LogLine.parse(lines.sorted { $0.0 > $1.0 }.map { "{\"at\":\"\(stamp($0.0))\",\($0.1)}" }.joined(separator: "\n"))
}

/// Two hours of one reading a minute, with five hot spells.
let history: [(Double, String)] = {
    var out: [(Double, String)] = []
    let spells: [(Int, Int, Int)] = [(78, 75, 6), (67, 63, 3), (58, 56, 5), (27, 23, 6), (18, 10, 12)]
    for m in 0..<110 {
        let hot = spells.contains { m <= $0.0 && m >= $0.1 }
        let cpu = hot ? 96 : 22 + (m * 37) % 31
        out.append((Double(m) * 60 + 5, "\"action\":\"reading\",\"cpu10s\":\(cpu),\"verdict\":\"\(hot ? "hot" : "cool")\""))
    }
    for (from, to, paused) in spells {
        out.append((Double(from) * 60, "\"action\":\"verdict\",\"verdict\":\"hot\",\"cause\":\"cpu\""))
        for i in 0..<paused { out.append((Double(from) * 60 - Double(i + 1), "\"action\":\"pause-bulk\",\"result\":\"paused\"")) }
        out.append((Double(to) * 60, "\"action\":\"verdict\",\"verdict\":\"cool\""))
    }
    return out
}()

func live(cpu: Int, hot: Bool = false, pressure: Int = 1, mem: Double = 9.1, dryRun: Bool = false) -> ViramaCore.Live {
    return ViramaCore.Live(at: now, cpu: cpu, pressure: pressure, hot: hot, dryRun: dryRun, memUsedGb: mem, memTotalGb: 16, version: "0.1.0")
}

let held = [
    PausedRun(id: "1", label: "virama \u{B7} npm test", pausedAt: ago(660), processes: 8, memMb: 344),
    PausedRun(id: "2", label: "atlas \u{B7} node --test worker", pausedAt: ago(120), processes: 4, memMb: 146),
    PausedRun(id: "3", label: "orbit \u{B7} pytest", pausedAt: ago(60), processes: 7, memMb: 183),
    PausedRun(id: "4", label: "atlas \u{B7} claude plugin test", pausedAt: ago(30), processes: 2, memMb: 79, capKind: "x"),
]

func running(_ l: ViramaCore.Live, _ paused: [PausedRun] = [], _ log: [(Double, String)] = history) -> EngineState {
    return EngineState(reading: .running, live: l, paused: paused, log: logLines(log))
}

let hotCpu: [(Double, String)] = [
    (131, "\"action\":\"verdict\",\"verdict\":\"hot\",\"cause\":\"cpu\""),
    (130, "\"action\":\"hot-report\",\"bulkRuns\":[{\"run\":\"atlas \u{B7} node --test\",\"cpu\":123,\"processes\":2},{\"run\":\"virama \u{B7} npm test\",\"cpu\":107,\"processes\":2}],\"topPrograms\":[{\"program\":\"claude\",\"cpu\":64}]"),
    (120, "\"action\":\"end-dead-work\",\"result\":\"ended orphan\",\"processes\":22"),
    (110, "\"action\":\"lower-bulk\",\"result\":\"lowered\",\"processes\":46"),
    (100, "\"action\":\"pause-bulk\",\"result\":\"paused\""),
    (90, "\"action\":\"pause-bulk\",\"result\":\"paused\""),
    (80, "\"action\":\"pause-bulk\",\"result\":\"paused\""),
    (70, "\"action\":\"trash-panda\",\"result\":\"started\",\"reason\":\"memory-hot\""),
]

let nothingToPause: [(Double, String)] = [
    (40, "\"action\":\"verdict\",\"verdict\":\"hot\",\"cause\":\"cpu\""),
    (39, "\"action\":\"hot-report\",\"bulkRuns\":[],\"topPrograms\":[{\"program\":\"claude\",\"cpu\":212},{\"program\":\"Xcode\",\"cpu\":180},{\"program\":\"node next\",\"cpu\":95}]"),
    (20, "\"action\":\"pause-bulk\",\"result\":\"no pausable run\""),
]

let watchOnly: [(Double, String)] = [
    (180, "\"action\":\"verdict\",\"verdict\":\"hot\",\"cause\":\"cpu\""),
    (120, "\"action\":\"lower-bulk\",\"result\":\"dry-run\",\"processes\":46"),
    (110, "\"action\":\"pause-bulk\",\"result\":\"dry-run\""),
    (108, "\"action\":\"pause-bulk\",\"result\":\"dry-run\""),
    (106, "\"action\":\"pause-bulk\",\"result\":\"dry-run\""),
    (104, "\"action\":\"pause-bulk\",\"result\":\"dry-run\""),
    (100, "\"action\":\"end-dead-work\",\"result\":\"dry-run: orphan\",\"processes\":22"),
]

let hotMemory: [(Double, String)] = [
    (35, "\"action\":\"verdict\",\"verdict\":\"hot\",\"cause\":\"memory\""),
    (34, "\"action\":\"hot-report\",\"topMemory\":[{\"program\":\"claude\",\"memMb\":3174}],\"toolServers\":[{\"program\":\"figma\",\"copies\":7,\"neverConnected\":0,\"memMb\":512},{\"program\":\"uv\",\"copies\":7,\"neverConnected\":3,\"memMb\":245}]"),
    (30, "\"action\":\"end-leftover-tests\",\"result\":\"ended\",\"freedMemMb\":1946,\"runs\":[{},{},{}]"),
    (25, "\"action\":\"fseventsd-restart\",\"result\":\"restarted\",\"beforeMb\":640,\"afterMb\":40"),
    (20, "\"action\":\"trash-panda\",\"result\":\"started\",\"reason\":\"memory-hot\""),
]

/// `count` resumed runs since the last hot spell: the outline cells.
func resumed(_ count: Int) -> [(Double, String)] {
    return (0..<count).map { (Double(300 - $0 * 10), "\"action\":\"resume\",\"processes\":3") }
}

/// What Trash Panda's history says about the cleanup Virama asked for.
func asked(_ seconds: Double, freed: Int64) -> [Run] {
    return [Run(by: "virama", startedAt: ago(seconds), finishedAt: ago(seconds - 5), freedBytes: freed)]
}

func trashState(free: Int64 = 132_800_000_000, cleaning: Bool = false, at: Date = now) -> TrashState {
    let t = TrashLive(at: at, preview: false, running: cleaning, disk: Disk(freeBytes: free, totalBytes: 494_400_000_000),
                      everySec: 3600, run: nil, nextRunAt: now.addingTimeInterval(2940), command: ["node", "tp"])
    let runs = [
        Run(by: "virama", startedAt: ago(7_900), finishedAt: ago(7_860), removed: 4, freedBytes: 4_100_000_000, freeBefore: 128_700_000_000, freeAfter: 132_800_000_000),
        Run(by: "virama", startedAt: ago(60), finishedAt: ago(50), freeBefore: free, freeAfter: free),
    ]
    return TrashState(live: t, history: runs, update: UpdateInfo(current: "0.1.1", latest: "0.1.1"))
}

struct Backdrop: View {
    var dark = false
    var body: some View {
        ZStack {
            LinearGradient(colors: dark ? [Color(hex: 0x1D2140), Color(hex: 0x3B2752)] : [Color(hex: 0xF3A77D), Color(hex: 0x7D6BC4)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
            if !dark {
                RadialGradient(colors: [Color(hex: 0xFFCF9E), .clear], center: .topLeading, startRadius: 0, endRadius: 500)
                RadialGradient(colors: [Color(hex: 0x9BB8FF), .clear], center: .topTrailing, startRadius: 0, endRadius: 420)
            }
        }
    }
}

@MainActor
func png<V: View>(_ view: V, _ name: String, _ out: URL, dark: Bool = false) throws {
    let styled = view
        .padding(20)
        .background(Backdrop(dark: dark))
        .environment(\.colorScheme, dark ? .dark : .light)
        .environment(\.surfaceStyle, .plain)
        .environment(\.timeZone, zone)
    let renderer = ImageRenderer(content: styled)
    renderer.scale = 2
    guard let cg = renderer.cgImage, let data = NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:]) else {
        throw NSError(domain: "virama-pictures", code: 1, userInfo: [NSLocalizedDescriptionKey: "could not render \(name)"])
    }
    try data.write(to: out.appendingPathComponent(name + ".png"))
    print("\(name).png: \(cg.width)x\(cg.height) px")
}

func load(_ state: EngineState, latest: String? = nil, resuming: LoadPanel.Resuming? = nil, trash: [Run] = []) -> LoadPanel {
    return LoadPanel.make(state: state, now: now, zone: zone, latest: latest, resuming: resuming, trash: trash)
}

func disk(_ trash: TrashState, linked: Bool = true) -> DiskPanel {
    let log = logLines([(7_900, "\"action\":\"trash-panda\",\"reason\":\"schedule\""), (60, "\"action\":\"trash-panda\",\"reason\":\"memory-hot\"")])
    return DiskPanel.make(trash: trash, linked: linked, log: log, now: now, zone: zone)
}

@MainActor
func renderAll() -> Int32 {
    let args = Array(CommandLine.arguments.dropFirst())
    guard args.count == 2 else {
        print("usage: virama-pictures <art dir> <out dir>")
        return 2
    }
    let artDir = URL(fileURLWithPath: args[0]), out = URL(fileURLWithPath: args[1])
    func image(_ name: String) -> Image? {
        return NSImage(contentsOf: artDir.appendingPathComponent(name)).map { Image(nsImage: $0) }
    }
    let art = SetupArt(claude: image("claude.svg"), cursor: image("cursor.svg"), logo: image("logo.png"))
    guard art.claude != nil, art.cursor != nil, art.logo != nil else {
        print("art missing in \(artDir.path)")
        return 1
    }
    var choices = SetupChoices()
    choices.helpers = [.claude, .cursor]

    do {
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

        for page in SetupPage.allCases {
            let still: Double
            switch page {
            case .welcome: still = 3.2
            case .helpers: still = 2.2
            case .fileWatcher: still = 3.2
            case .updates: still = 4.6
            case .counts: still = 4.0
            case .ready, .on: still = 4.0
            case .needsNode: still = 1.6
            default: still = page.scene.stills[1]
            }
            try png(SetupView(page: page, choices: choices, art: art, time: still).surface(radius: 26),
                    "setup-\(page.rawValue)-\(page.scene.rawValue)", out)
        }
        // The three stills under each page of the design, one strip per scene.
        for scene in SetupScene.allCases {
            try png(HStack(spacing: 10) {
                ForEach(scene.stills, id: \.self) { SceneStage(scene: scene, art: art, time: $0) }
            }, "scene-\(scene.rawValue)", out)
        }

        let quiet = disk(trashState())
        func panel(_ l: LoadPanel, _ failure: Failure? = nil) -> some View {
            return PanelView(tab: .load, load: l, disk: quiet, failure: failure)
        }
        try png(HStack(alignment: .top, spacing: 16) {
            panel(load(running(live(cpu: 34, mem: 8.4))))
            panel(load(running(live(cpu: 42), held, history + resumed(2))))
            panel(load(running(live(cpu: 100, hot: true), Array(held.prefix(3)), hotCpu), trash: asked(70, freed: 0)))
        }, "load-1-cool-held-hot", out)
        try png(HStack(alignment: .top, spacing: 16) {
            panel(load(running(live(cpu: 96, hot: true, mem: 10.2), [], nothingToPause)))
            panel(load(running(live(cpu: 97, hot: true, mem: 9.4, dryRun: true), [], watchOnly)))
            panel(load(running(live(cpu: 48), [held[3]], history + resumed(3)), resuming: LoadPanel.Resuming(done: 3, of: 4)))
        }, "load-2-nothing-watch-resuming", out)
        try png(HStack(alignment: .top, spacing: 16) {
            panel(load(running(live(cpu: 42), held)), Failure(what: "Could not resume.", said: "Virama said: \"Permission denied\". The runs stay held."))
            panel(load(EngineState(reading: .off(last: ago(240)), live: live(cpu: 0))))
            panel(load(EngineState(reading: .unreadable, live: live(cpu: 0))))
            panel(load(running(live(cpu: 28, mem: 7.9), [], []), latest: "0.2.0"))
        }, "load-3-failed-off-unreadable-update", out)

        var settings = ViramaCore.Settings()
        settings.endOrphans = true
        try png(HStack(alignment: .top, spacing: 16) {
            panel(load(running(live(cpu: 61, hot: true, pressure: 2, mem: 15.1), [], hotMemory), trash: asked(20, freed: 3_200_000_000)))
            SettingsView(settings: settings, startAtLogin: true)
        }, "load-4-memory-settings", out)

        func diskPanel(_ d: DiskPanel) -> some View {
            return PanelView(tab: .disk, load: load(running(live(cpu: 34))), disk: d)
        }
        try png(HStack(alignment: .top, spacing: 16) {
            diskPanel(quiet)
            diskPanel(disk(trashState(cleaning: true)))
            diskPanel(disk(trashState(free: 39_500_000_000)))
        }, "disk-1-normal-cleaning-critical", out)
        try png(HStack(alignment: .top, spacing: 16) {
            diskPanel(disk(TrashState()))
            diskPanel(disk(trashState(), linked: false))
            diskPanel(disk(trashState(at: ago(7200))))
        }, "disk-2-missing-apart-off", out)

        try png(PanelView(tab: .load, load: load(running(live(cpu: 38, mem: 8.8), Array(held.prefix(2)), history + resumed(1))), disk: quiet), "dark", out, dark: true)

        let icons: [IconState] = [.plain, .held(3), .hot("CPU 100%"), .hot("Memory"), .diskCritical(8), .off, .diskLow(11),
                                  .cleaning("\u{2212}4.1 GB"), .watchOnly, .update, .unreadable, .notSetUp]
        try png(VStack(alignment: .trailing, spacing: 8) {
            ForEach(Array(icons.enumerated()), id: \.offset) { MenuBarLabel(state: $0.element) }
        }.padding(10).frame(width: 220, alignment: .trailing).background(Color.white.opacity(0.7)), "icons", out)

        try png(VStack(spacing: 12) {
            NoticeView(notice: Notice(title: "Hot", text: "CPU 100% \u{B7} pausing test runs"), logo: art.logo, island: true)
            NoticeView(notice: Notice(title: "Cool again", text: "Held 3 runs for 6 min"), logo: art.logo, island: true)
            NoticeView(notice: Notice(title: "Cool again", text: "2 runs lost: their session ended while paused"), logo: art.logo, island: true)
            NoticeView(notice: Notice(title: "Hot", text: "CPU 97% \u{B7} pausing test runs"), logo: art.logo, island: false)
        }.frame(width: 460), "notices", out)

        // Keeping code folders out of Spotlight: each screen of the sheet, the guide, the warning and the switch.
        let code = ["~/Desktop/atlas", "~/code/orbit", "~/work/agents", "~/wt/virama", "~/projects/site"]
        let wanted = code.map { "/Users/me" + $0.dropFirst() }
        try png(SpotlightSheet(step: .choose, folders: code), "spotlight-1-choose", out)
        try png(SpotlightSheet(step: .approve, folders: code), "spotlight-2-approve", out)
        try png(SpotlightSheet(step: .done("5 folders excluded from Spotlight"), folders: code), "spotlight-3-done", out)
        try png(SpotlightSheet(step: .failed("macOS refused access to Spotlight's list: give Full Disk Access to \(Spotlight.name)"), folders: code),
                "spotlight-4-failed", out)
        try png(SpotlightGuide(rows: code.enumerated().map { SpotlightGuide.Row(path: wanted[$0.offset], shown: $0.element, done: $0.offset < 2) }),
                "spotlight-5-guide", out)
        let manual = SpotlightStatus(mode: .manual, wanted: wanted + ["/Users/me/code/new-repo"], excluded: Set(wanted))
        try png(VStack(alignment: .leading, spacing: 10) {
            SpotlightWarning(text: manual.warning ?? "")
            PanelView(tab: .load, load: load(running(live(cpu: 34, mem: 8.4))), disk: quiet)
        }, "spotlight-6-warning", out)
        try png(SettingsView(settings: settings, startAtLogin: true, spotlight: SpotlightStatus(mode: .helper, wanted: wanted, excluded: Set(wanted))),
                "spotlight-7-settings", out)
        try png(SpotlightSheet(step: .choose, folders: code), "spotlight-1-choose-dark", out, dark: true)
        try png(SpotlightSheet(step: .approve, folders: code), "spotlight-2-approve-dark", out, dark: true)
        try png(SettingsView(settings: settings, startAtLogin: true, spotlight: SpotlightStatus(mode: .helper, wanted: wanted, excluded: Set(wanted))),
                "spotlight-7-settings-dark", out, dark: true)
    } catch {
        print("failed: \(error.localizedDescription)")
        return 1
    }
    return 0
}

exit(MainActor.assumeIsolated { renderAll() })

import SwiftUI
import AppKit
import ViramaCore
import TrashPandaCore

/// A command that failed: what it was, and what Virama said.
public struct Failure: Equatable, Sendable {
    public var what: String
    public var said: String
    public init(what: String, said: String) {
        self.what = what
        self.said = said
    }
}

/// The panel under the icon: two tabs, Load (Virama) and Disk (Trash Panda).
public struct PanelView: View {
    let tab: PanelTab
    let load: LoadPanel
    let disk: DiskPanel
    let failure: Failure?
    let onTab: (PanelTab) -> Void
    let onLoad: (PanelAction) -> Void
    let onDisk: (DiskAction) -> Void
    let onUpdate: () -> Void
    let onRetry: () -> Void
    let onSettings: (() -> Void)?

    public init(tab: PanelTab, load: LoadPanel, disk: DiskPanel, failure: Failure? = nil,
                onTab: @escaping (PanelTab) -> Void = { _ in }, onLoad: @escaping (PanelAction) -> Void = { _ in },
                onDisk: @escaping (DiskAction) -> Void = { _ in }, onUpdate: @escaping () -> Void = {},
                onRetry: @escaping () -> Void = {}, onSettings: (() -> Void)? = nil) {
        self.tab = tab
        self.load = load
        self.disk = disk
        self.failure = failure
        self.onTab = onTab
        self.onLoad = onLoad
        self.onDisk = onDisk
        self.onUpdate = onUpdate
        self.onRetry = onRetry
        self.onSettings = onSettings
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            TabBar(selected: tab, disk: disk.tab, alert: disk.level == .critical, pick: onTab)
            switch tab {
            case .load: loadTab
            case .disk: diskTab
            }
        }
        .font(.system(size: 13))
        .padding(14)
        .frame(width: 380)
        .surface()
    }

    @ViewBuilder
    private var loadTab: some View {
        PanelHead(title: load.title, sub: load.sub, badge: load.badge, held: load.held, resumed: load.resumed)
        ForEach(Array(load.meters.enumerated()), id: \.offset) { _, meter in MeterView(meter: meter) }
        if failure == nil, let chart = load.chart { CpuChartView(chart: chart) }
        if let banner = load.banner { Banner(title: banner.title, text: banner.text) }
        if load.title != "Hot", let say = load.say { SayBlock(text: say) }
        ForEach(Array(load.blocks.enumerated()), id: \.element.id) { i, block in
            BlockView(title: block.title, right: block.right, rows: Array(block.rows.prefix(6)))
            // The memory note sits between what Virama did and what holds the memory.
            if load.title == "Hot", i == 0, let say = load.say { SayBlock(text: say) }
        }
        if load.title == "Hot", load.blocks.isEmpty, let say = load.say { SayBlock(text: say) }
        if let failure {
            Banner(title: failure.what, text: failure.said, error: true, actionTitle: "Try again", action: onRetry)
        } else if let button = load.button {
            CapsuleButton(button.title, secondary: button.secondary, enabled: button.enabled, busy: button.busy, wide: true) { onLoad(button.action) }
        }
        HStack(spacing: 8) {
            FootView(foot: load.foot, onUpdate: onUpdate)
            if let onSettings {
                Button(action: onSettings) { Image(systemName: "gearshape").foregroundStyle(.secondary) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Settings")
            }
        }
    }

    @ViewBuilder
    private var diskTab: some View {
        PanelHead(title: disk.title, sub: disk.sub, critical: disk.level == .critical)
        if let used = disk.used {
            MeterView(meter: Meter(left: "", right: "", fraction: used, red: disk.level == .critical))
        }
        if let graph = disk.graph { DiskChartView(graph: graph) }
        if disk.offerLink {
            Banner(title: "Working apart.", text: "Trash Panda runs on its own schedule. Let Virama ask it to clean when memory is short.",
                   actionTitle: "Use together") { onDisk(.useTogether) }
        }
        if let say = disk.say { SayBlock(text: say) }
        if !disk.rows.isEmpty { BlockView(title: "", right: "", rows: disk.rows) }
        if let failure {
            Banner(title: failure.what, text: failure.said, error: true, actionTitle: "Try again", action: onRetry)
        } else if let button = disk.button {
            CapsuleButton(button, busy: disk.busy, wide: true) { onDisk(disk.action) }
        }
        if !disk.foot.left.isEmpty { FootView(foot: disk.foot) }
    }
}

/// CPU over the last two hours: smoothed, the two marks dashed, a stop sign with the count over each hot spell.
struct CpuChartView: View {
    let chart: CpuChart

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("CPU, last 2 hours").foregroundStyle(.secondary)
                Spacer()
                Text(chart.right).monospacedDigit()
            }
            .font(.system(size: 11))
            Canvas { ctx, size in
                let pr: CGFloat = 30, pt: CGFloat = 20, pb: CGFloat = 14
                let w = size.width - pr, h = size.height - pt - pb
                func x(_ f: Double) -> CGFloat { CGFloat(f) * w }
                func y(_ c: Double) -> CGFloat { pt + CGFloat(1 - c / 100) * h }
                for spell in chart.spells {
                    let width = max(2, x(spell.to) - x(spell.from))
                    ctx.fill(Path(roundedRect: CGRect(x: x(spell.from), y: pt, width: width, height: h), cornerRadius: 2),
                             with: .color(.primary.opacity(0.07)))
                    if spell.paused > 0 {
                        let c = CGPoint(x: x(spell.from) + width / 2, y: 9)
                        ctx.fill(Path(octagonAt: c, radius: 8), with: .color(.primary.opacity(0.85)))
                        ctx.draw(Text("\(spell.paused)").font(.system(size: 8.5, weight: .bold)).foregroundColor(Color(nsColor: .textBackgroundColor)), at: c)
                    }
                }
                for (mark, opacity) in [(chart.highMark, 0.5), (chart.lowMark, 0.22)] {
                    var line = Path()
                    line.move(to: CGPoint(x: 0, y: y(Double(mark))))
                    line.addLine(to: CGPoint(x: w, y: y(Double(mark))))
                    ctx.stroke(line, with: .color(.primary.opacity(opacity)), style: StrokeStyle(lineWidth: 1, dash: [2, 3]))
                    ctx.draw(Text("\(mark)%").font(.system(size: 9.5)).foregroundColor(.secondary),
                             at: CGPoint(x: w + 4, y: y(Double(mark))), anchor: .leading)
                }
                let raw = chart.points
                // A centred 3-point average, then a curve through the points.
                let pts: [CGPoint] = raw.indices.map { i in
                    let window = raw[max(0, i - 1)...min(raw.count - 1, i + 1)]
                    let avg = window.reduce(0.0) { $0 + $1.y } / Double(window.count)
                    return CGPoint(x: x(raw[i].x), y: y(avg))
                }
                var line = Path()
                line.move(to: pts[0])
                for i in 0..<(pts.count - 1) {
                    let p0 = pts[max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[min(pts.count - 1, i + 2)]
                    line.addCurve(to: p2,
                                  control1: CGPoint(x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6),
                                  control2: CGPoint(x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6))
                }
                var area = line
                area.addLine(to: CGPoint(x: pts[pts.count - 1].x, y: y(0)))
                area.addLine(to: CGPoint(x: pts[0].x, y: y(0)))
                area.closeSubpath()
                ctx.fill(area, with: .color(.primary.opacity(0.08)))
                ctx.stroke(line, with: .color(.primary.opacity(0.8)), style: StrokeStyle(lineWidth: 1.7, lineCap: .round, lineJoin: .round))
                ctx.draw(Text(chart.startText).font(.system(size: 9.5)).foregroundColor(.secondary), at: CGPoint(x: 0, y: size.height), anchor: .bottomLeading)
                ctx.draw(Text(chart.endText).font(.system(size: 9.5)).foregroundColor(.secondary), at: CGPoint(x: w, y: size.height), anchor: .bottomTrailing)
            }
            .frame(height: 108)
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .inset()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("CPU, last 2 hours. \(chart.right)")
    }
}

/// Free space today, the low and critical marks dashed, a ring where a run gave space back.
struct DiskChartView: View {
    let graph: Graph
    @Environment(\.timeZone) private var zone

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Free space, today").font(.system(size: 11)).foregroundStyle(.secondary)
            Canvas { ctx, size in
                let pr: CGFloat = 44, pt: CGFloat = 14, pb: CGFloat = 14
                let w = size.width - pr, h = size.height - pt - pb
                let span = max(1, graph.end.timeIntervalSince(graph.start))
                let top = Double(max(graph.points.map { $0.freeBytes }.max() ?? 1, graph.lowBytes)) * 1.15
                func x(_ d: Date) -> CGFloat { CGFloat(d.timeIntervalSince(graph.start) / span) * w }
                func y(_ b: Int64) -> CGFloat { pt + CGFloat(1 - Double(b) / top) * h }
                for (bytes, name, color) in [(graph.lowBytes, "Low", Color.secondary), (graph.criticalBytes, "Critical", Palette.stop)] {
                    var line = Path()
                    line.move(to: CGPoint(x: 0, y: y(bytes)))
                    line.addLine(to: CGPoint(x: w, y: y(bytes)))
                    ctx.stroke(line, with: .color(color.opacity(0.5)), style: StrokeStyle(lineWidth: 1, dash: [2, 3]))
                    ctx.draw(Text(name).font(.system(size: 9.5)).foregroundColor(color), at: CGPoint(x: w + 4, y: y(bytes)), anchor: .leading)
                }
                var line = Path()
                for (i, p) in graph.points.enumerated() {
                    let at = CGPoint(x: x(p.at), y: y(p.freeBytes))
                    if i == 0 { line.move(to: at) } else { line.addLine(to: at) }
                }
                if let first = graph.points.first, let last = graph.points.last {
                    var area = line
                    area.addLine(to: CGPoint(x: x(last.at), y: y(0)))
                    area.addLine(to: CGPoint(x: x(first.at), y: y(0)))
                    area.closeSubpath()
                    ctx.fill(area, with: .color(.primary.opacity(0.1)))
                }
                ctx.stroke(line, with: .color(.primary.opacity(0.8)), style: StrokeStyle(lineWidth: 1.8, lineJoin: .round))
                for r in graph.reclaims {
                    let c = CGPoint(x: x(r.at), y: y(r.freeBytes))
                    let ring = Path(ellipseIn: CGRect(x: c.x - 3.2, y: c.y - 3.2, width: 6.4, height: 6.4))
                    ctx.fill(ring, with: .color(.white))
                    ctx.stroke(ring, with: .color(.primary.opacity(0.8)), lineWidth: 1.6)
                    ctx.draw(Text(DiskPanel.cleared(r.gainedBytes)).font(.system(size: 9.5, weight: .semibold)).foregroundColor(.primary),
                             at: CGPoint(x: c.x - 6, y: c.y - 8), anchor: .trailing)
                }
                ctx.draw(Text(Format.hour(graph.start, zone)).font(.system(size: 9.5)).foregroundColor(.secondary), at: CGPoint(x: 0, y: size.height), anchor: .bottomLeading)
                ctx.draw(Text(Format.hour(graph.end, zone)).font(.system(size: 9.5)).foregroundColor(.secondary), at: CGPoint(x: w, y: size.height), anchor: .bottomTrailing)
            }
            .frame(height: 96)
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .inset()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Free space today")
    }
}

// MARK: settings

public enum SettingsChange: Equatable, Sendable {
    case marks(high: Int, low: Int)
    case holdSec(Int)
    case endOrphans(Bool)
    case endLeftoverTests(Bool)
    case fileWatcher(Bool)
    case watchOnly(Bool)
    case startAtLogin(Bool)
    case autoUpdate(Bool)
    case spotlight(Bool)
    case helpers
    case quit
}

public struct SettingsView: View {
    let settings: ViramaCore.Settings
    let startAtLogin: Bool
    let spotlight: SpotlightStatus?
    let change: (SettingsChange) -> Void
    let canQuit: Bool

    public init(settings: ViramaCore.Settings, startAtLogin: Bool, spotlight: SpotlightStatus? = nil, canQuit: Bool = false,
                change: @escaping (SettingsChange) -> Void = { _ in }) {
        self.settings = settings
        self.startAtLogin = startAtLogin
        self.spotlight = spotlight
        self.canQuit = canQuit
        self.change = change
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Settings").font(.system(size: 14, weight: .semibold))
            group("Step in") {
                mark("CPU above", settings.highMark) { change(.marks(high: $0, low: settings.lowMark)) }
                Divider().opacity(0.5)
                mark("Cool below", settings.lowMark) { change(.marks(high: settings.highMark, low: $0)) }
                Divider().opacity(0.5)
                HStack {
                    Text("For at least")
                    Spacer()
                    HStack(spacing: 0) {
                        ForEach([10, 30, 60, 120], id: \.self) { sec in
                            Button(action: { change(.holdSec(sec)) }) {
                                Text(sec < 60 ? "\(sec) s" : "\(sec / 60) min")
                                    .font(.system(size: 11.5, weight: settings.holdSec == sec ? .semibold : .regular))
                                    .padding(.horizontal, 7).padding(.vertical, 2)
                                    .foregroundStyle(settings.holdSec == sec ? Palette.ink : Color.secondary)
                                    .background(RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(settings.holdSec == sec ? 1 : 0)))
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(settings.holdSec == sec ? .isSelected : [])
                        }
                    }
                    .padding(1)
                    .background(RoundedRectangle(cornerRadius: 7).fill(Color.primary.opacity(0.06)))
                }
                .padding(.vertical, 5)
            }
            group("Steps") {
                toggle("End runs whose session has gone", "", settings.endOrphans) { .endOrphans($0) }
                Divider().opacity(0.5)
                toggle("End leftover test runs", "When memory is short", settings.endLeftoverTests) { .endLeftoverTests($0) }
                Divider().opacity(0.5)
                toggle("Keep the file watcher small", "Restarts it past \(settings.fseventsdRestartMb) MB", settings.fseventsdRestart) { .fileWatcher($0) }
                Divider().opacity(0.5)
                toggle("Watch only, take no step", "", settings.dryRun) { .watchOnly($0) }
                Divider().opacity(0.5)
                toggle("Keep code folders out of Spotlight", spotlightLine, spotlight.map { $0.mode != .off } ?? false) { .spotlight($0) }
            }
            group("App") {
                toggle("Start at login", "", startAtLogin) { .startAtLogin($0) }
                Divider().opacity(0.5)
                toggle("Update automatically", "", settings.autoUpdate) { .autoUpdate($0) }
                Divider().opacity(0.5)
                HStack {
                    Text("Your AI helpers")
                    Spacer()
                    Button(action: { change(.helpers) }) { Text("Change").underline().foregroundStyle(.secondary) }.buttonStyle(.plain)
                }
                .padding(.vertical, 5)
            }
            if canQuit {
                Button(action: { change(.quit) }) { Text("Quit Virama").underline().foregroundStyle(.secondary) }.buttonStyle(.plain)
            }
        }
        .font(.system(size: 12.5))
        .padding(14)
        .frame(width: 340)
        .surface()
    }

    private var spotlightLine: String {
        guard let spotlight else { return "" }
        switch spotlight.mode {
        case .off: return "Spotlight takes CPU from agent work"
        case .helper: return spotlight.summary
        case .manual: return "You add the folders \u{B7} " + spotlight.summary
        }
    }

    private func group<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title).font(.system(size: 11)).foregroundStyle(.secondary)
            content()
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .inset()
    }

    private func toggle(_ title: String, _ sub: String, _ on: Bool, _ make: @escaping (Bool) -> SettingsChange) -> some View {
        Button(action: { change(make(!on)) }) {
            HStack {
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                    if !sub.isEmpty { Text(sub).font(.system(size: 11.5)).foregroundStyle(.secondary) }
                }
                Spacer()
                SwitchView(on: on)
            }
            .contentShape(Rectangle())
            .padding(.vertical, 5)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityValue(on ? "On" : "Off")
        .accessibilityAddTraits(.isButton)
    }

    private func mark(_ title: String, _ value: Int, _ commit: @escaping (Int) -> Void) -> some View {
        HStack(spacing: 8) {
            Text(title)
            Spacer()
            MarkSlider(value: value, label: title, commit: commit).frame(width: 120)
            Text("\(value)%").fontWeight(.semibold).monospacedDigit().frame(width: 44, alignment: .trailing)
        }
        .padding(.vertical, 4)
    }
}

/// 40 to 95, the engine's range. Drawn by hand, so it also draws into pictures.
struct MarkSlider: View {
    let value: Int
    let label: String
    let commit: (Int) -> Void
    @State private var dragging: Int?
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        GeometryReader { geo in
            let shown = dragging ?? value
            let x = CGFloat(shown - 40) / 55 * geo.size.width
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.15)).frame(height: 4)
                Capsule().fill(Color.primary.opacity(0.8)).frame(width: max(4, x), height: 4)
                Circle().fill(scheme == .dark ? Color.white : Palette.dark).frame(width: 15, height: 15).shadow(color: .black.opacity(0.3), radius: 1.5, y: 1)
                    .offset(x: min(max(0, x - 7.5), geo.size.width - 15))
            }
            .frame(height: geo.size.height)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0)
                .onChanged { g in dragging = pick(g.location.x, geo.size.width) }
                .onEnded { g in
                    dragging = nil
                    commit(pick(g.location.x, geo.size.width))
                })
        }
        .frame(height: 18)
        .accessibilityElement()
        .accessibilityLabel(label)
        .accessibilityValue("\(value) percent")
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: commit(min(95, value + 1))
            case .decrement: commit(max(40, value - 1))
            @unknown default: break
            }
        }
    }

    private func pick(_ x: CGFloat, _ width: CGFloat) -> Int {
        let f = min(max(0, Double(x / max(1, width))), 1)
        return Int((40 + f * 55).rounded())
    }
}

// MARK: menu bar icon and notices

public struct MenuBarLabel: View {
    let state: IconState
    let ink: Color

    public init(state: IconState, ink: Color = .black) {
        self.state = state
        self.ink = ink
    }

    public var body: some View {
        let color = state.critical ? Color.white : ink
        HStack(spacing: 4) {
            Glyph().fill(color, style: FillStyle(eoFill: true)).frame(width: 16, height: 16).opacity(state.dimmed ? 0.4 : 1)
            if state.cells > 0 {
                HStack(spacing: 1) {
                    ForEach(0..<state.cells, id: \.self) { _ in Hexagon().fill(color).frame(width: 7, height: 8) }
                }
            }
            if let text = state.text {
                Text(text).font(.system(size: 12, weight: .semibold)).monospacedDigit().foregroundStyle(color).fixedSize()
            }
        }
        .padding(.horizontal, state.critical ? 9 : 4)
        .frame(height: 20)
        .background {
            if state.critical {
                CutCorners(cut: 7).fill(Color(white: 0.07))
            } else if case .cleaning = state {
                RoundedRectangle(cornerRadius: 6, style: .continuous).fill(ink.opacity(0.14))
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(state.spoken)
    }
}

/// The island under the notch, or the pill on a Mac with none.
public struct NoticeView: View {
    let notice: Notice
    let logo: Image?
    let island: Bool

    public init(notice: Notice, logo: Image?, island: Bool) {
        self.notice = notice
        self.logo = logo
        self.island = island
    }

    public var body: some View {
        let row = HStack(spacing: 9) {
            if let logo { logo.resizable().scaledToFit().frame(width: 24, height: 24) }
            Text(notice.title).font(.system(size: 13.5, weight: .bold))
            Text(notice.text).font(.system(size: 12)).foregroundStyle(island ? Color(white: 0.74) : Color.secondary)
        }
        .fixedSize()
        .padding(.leading, 10).padding(.trailing, 16)
        if island {
            row.foregroundStyle(.white).frame(height: 34)
                .background(UnevenRoundedRectangle(bottomLeadingRadius: 16, bottomTrailingRadius: 16).fill(Color.black))
        } else {
            row.padding(.vertical, 7).surface(radius: 19).padding(8)
        }
    }
}

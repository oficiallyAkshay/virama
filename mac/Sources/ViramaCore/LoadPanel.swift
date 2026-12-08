import Foundation
import TrashPandaCore

// What the Load tab says, worked out from the engine's files. The views only draw this.

public struct Row: Equatable, Identifiable, Sendable {
    public var id: String
    public var title: String
    public var sub: String
    public var figure: String
    /// A grey figure: nothing happened.
    public var quiet: Bool
    /// The shell tone of a held run, 0 to 2; nil for no cell.
    public var cell: Int?

    public init(_ title: String, sub: String = "", figure: String = "", quiet: Bool = false, cell: Int? = nil, id: String? = nil) {
        self.title = Words.label(title)
        self.sub = Words.label(sub)
        self.figure = Words.label(figure)
        self.quiet = quiet
        self.cell = cell
        self.id = id ?? title + sub + figure
    }
}

public struct Block: Equatable, Identifiable, Sendable {
    public var id: String { return title }
    public var title: String
    public var right: String
    public var rows: [Row]

    public init(_ title: String, right: String = "", rows: [Row]) {
        self.title = Words.label(title)
        self.right = Words.label(right)
        self.rows = rows
    }
}

public struct Meter: Equatable, Sendable {
    public var left: String
    public var right: String
    public var fraction: Double
    public var red: Bool
    /// Where Virama steps in and where it counts as cool again, on the CPU bar only.
    public var stepAt: Double?
    public var coolAt: Double?

    public init(left: String, right: String, fraction: Double, red: Bool = false, stepAt: Double? = nil, coolAt: Double? = nil) {
        self.left = left
        self.right = right
        self.fraction = min(max(fraction, 0), 1)
        self.red = red
        self.stepAt = stepAt
        self.coolAt = coolAt
    }
}

public struct CpuChart: Equatable, Sendable {
    /// Our own point: with Foundation alone, CGPoint is not Equatable.
    public struct Point: Equatable, Sendable {
        public var x: Double
        public var y: Double
    }
    public struct Spell: Equatable, Sendable {
        public var from: Double
        public var to: Double
        public var paused: Int
    }
    /// x is 0 (two hours ago) to 1 (now), y is CPU 0 to 100.
    public var points: [Point]
    public var spells: [Spell]
    public var highMark: Int
    public var lowMark: Int
    public var startText: String
    public var endText: String
    public var right: String
}

public enum PanelAction: Equatable, Sendable {
    case resumeAll, start, turnOffWatchOnly, openLog
}

public struct PanelButton: Equatable, Sendable {
    public var title: String
    public var action: PanelAction
    public var enabled: Bool
    public var secondary: Bool
    /// At work: dimmed less than a button with nothing to do.
    public var busy: Bool

    public init(_ title: String, _ action: PanelAction, enabled: Bool = true, secondary: Bool = false, busy: Bool = false) {
        self.title = Words.label(title)
        self.action = action
        self.enabled = enabled
        self.secondary = secondary
        self.busy = busy
    }
}

public struct Foot: Equatable, Sendable {
    public var left: String
    public var right: String
    public var updateButton: Bool

    public init(left: String = "Up to date", right: String = "", updateButton: Bool = false) {
        self.left = left
        self.right = right
        self.updateButton = updateButton
    }
}

public struct LoadPanel: Equatable, Sendable {
    public enum Badge: Equatable, Sendable { case none, hot, watchOnly }

    public var title: String
    public var sub: String
    public var badge: Badge = .none
    public var held = 0
    public var resumed = 0
    public var meters: [Meter] = []
    public var chart: CpuChart?
    public var banner: (title: String, text: String)? { return bannerTitle.map { ($0, bannerText) } }
    public var bannerTitle: String?
    public var bannerText = ""
    public var say: String?
    public var blocks: [Block] = []
    public var button: PanelButton?
    public var foot = Foot()

    /// Resume-all progress while it works: (done, of).
    public struct Resuming: Equatable, Sendable {
        public var done: Int
        public var of: Int
        public init(done: Int, of: Int) {
            self.done = done
            self.of = of
        }
    }

    public static func make(state: EngineState, now: Date, zone: TimeZone, latest: String? = nil,
                            resuming: Resuming? = nil, trash: [Run] = []) -> LoadPanel {
        let version = state.live?.version
        var foot = Foot(right: version.map { "Version \($0)" } ?? "")
        if let latest, let version, isNewer(latest, than: version) {
            foot.left = "Virama \(latest) is out"
            foot.updateButton = true
        }
        var p: LoadPanel
        switch state.reading {
        case .notSetUp:
            p = LoadPanel(title: "Not set up", sub: "Setup is not finished")
            p.button = PanelButton("Set up Virama", .start)
        case .off(let last):
            p = LoadPanel(title: "Not running", sub: last.map { "Last reading \(Words.duration(now.timeIntervalSince($0))) ago" } ?? "No reading yet")
            p.say = "Virama stopped. It resumed every run it held before it stopped."
            p.button = PanelButton("Start Virama", .start)
        case .unreadable:
            p = LoadPanel(title: "Could not read", sub: "Virama's state file is damaged")
            p.say = "The panel shows no figures it cannot read. It tries again every 3 seconds."
            p.button = PanelButton("Open the log", .openLog, secondary: true)
        case .running:
            p = running(state, state.live!, now: now, zone: zone, resuming: resuming, trash: trash)
        }
        p.foot = foot
        return p
    }

    private static func running(_ state: EngineState, _ live: Live, now: Date, zone: TimeZone, resuming: Resuming?, trash: [Run]) -> LoadPanel {
        let log = state.log
        let held = state.paused.sorted { $0.pausedAt < $1.pausedAt }
        let verdicts = log.filter { $0.action == "verdict" }
        let hotLine = verdicts.last { $0.string("verdict") == "hot" }
        let memory = live.hot && (live.pressure >= 2 || hotLine?.string("cause") == "memory")
        let since = hotLine.map { $0.at } ?? now

        var p: LoadPanel
        if live.dryRun {
            p = LoadPanel(title: "Watch only", sub: "Virama notes steps and takes none")
            p.badge = .watchOnly
        } else if live.hot {
            let lasted = Words.duration(now.timeIntervalSince(since) + Double(live.holdSec), exact: true)
            let why = memory ? "Memory pressure \(pressureWord(live.pressure)) for \(lasted)" : "CPU over \(live.highMark)% for \(lasted)"
            p = LoadPanel(title: "Hot", sub: why)
            p.badge = .hot
        } else {
            let today = verdicts.filter { $0.string("verdict") == "hot" && sameDay($0.at, now, zone) }.count
            let sub = resuming != nil ? "Resuming all held runs"
                : !held.isEmpty ? "Resuming one run every 10 s"
                : today == 0 ? "Nothing held" : "Nothing held \u{B7} \(Words.count(today, "hot spell")) today"
            p = LoadPanel(title: "Cool", sub: sub)
        }
        p.held = held.count
        if !live.hot, !held.isEmpty {
            p.resumed = min(6, log.filter { $0.action == "resume" && $0.at >= since && $0.result != "dry-run" }.count)
        }

        let cpuRed = live.hot && !memory && !live.dryRun
        p.meters = [Meter(left: "CPU \(live.cpu)%", right: cpuRed ? "Cool again under \(live.lowMark)%" : "Steps in at \(live.highMark)%",
                          fraction: Double(live.cpu) / 100, red: cpuRed,
                          stepAt: Double(live.highMark) / 100, coolAt: Double(live.lowMark) / 100)]
        if let used = live.memUsedGb, let total = live.memTotalGb, total > 0 {
            p.meters.append(Meter(left: "Memory \(trim(used)) of \(trim(total)) GB", right: "Pressure \(pressureWord(live.pressure))",
                                  fraction: used / total, red: memory && !live.dryRun))
        }

        let spell = log.filter { $0.at >= since }
        if live.dryRun {
            let rows = steps(spell, dryRun: true).rows
            if !rows.isEmpty { p.blocks.append(Block("Would have, since \(Words.clock(since, zone))", rows: rows)) }
            p.button = PanelButton("Turn off watch only", .turnOffWatchOnly)
            return p
        }
        if live.hot {
            let done = steps(spell, dryRun: false, trash: trash)
            if !done.rows.isEmpty {
                p.blocks.append(Block("Since \(Words.clock(since, zone))", right: done.freedMb > 0 ? "Freed \(Words.megabytes(done.freedMb))" : "", rows: done.rows))
            }
            if memory {
                p.say = "Under memory pressure Virama does not pause runs: a paused run keeps its memory."
            } else if held.isEmpty, spell.contains(where: { $0.action == "pause-bulk" && $0.result == "no pausable run" }) {
                p.bannerTitle = "Nothing to pause."
                p.bannerText = "The CPU is your sessions and apps, which Virama never touches."
            }
            if let report = log.last(where: { $0.action == "hot-report" && $0.at >= since.addingTimeInterval(-5) }) {
                let lowered = spell.contains { $0.action == "lower-bulk" && $0.result == "lowered" }
                p.blocks.append(holders(report, memory: memory, lowered: lowered))
            }
        } else if held.isEmpty || resuming == nil {
            p.chart = chart(log, live: live, held: held.count, now: now, zone: zone)
        }

        // While hot, the panel says what Virama did; the cells and the button stand for the held runs.
        if !held.isEmpty, !live.hot {
            let total = held.reduce(0) { $0 + $1.memMb }
            let next = held.firstIndex { $0.capKind == nil }
            let rows = held.enumerated().map { (i, run) -> Row in
                let sub = run.capKind != nil ? "Held by its cap" : "Paused \(Words.duration(now.timeIntervalSince(run.pausedAt)))"
                let turn = i == next ? " \u{B7} resumes next" : ""
                return Row(run.label, sub: "\(sub) \u{B7} \(Words.count(run.processes, "process", "processes"))\(turn)",
                           figure: Words.megabytes(run.memMb), cell: i % 3, id: run.id)
            }
            p.blocks.append(Block("Held", right: Words.megabytes(total), rows: rows))
        }

        let resumable = held.filter { $0.capKind == nil }.count
        if let resuming {
            p.button = PanelButton("Resuming \(resuming.done) of \(resuming.of)\u{2026}", .resumeAll, enabled: false, busy: true)
        } else if resumable > 0 {
            p.button = PanelButton("Resume all \(resumable) now", .resumeAll)
        } else {
            p.button = PanelButton(held.isEmpty ? "Nothing held" : "Held by its cap", .resumeAll, enabled: false)
        }
        return p
    }

    /// The steps of one hot spell, summed from the log.
    static func steps(_ spell: [LogLine], dryRun: Bool, trash: [Run] = []) -> (rows: [Row], freedMb: Double) {
        func lines(_ action: String, _ results: [String]) -> [LogLine] {
            return spell.filter { l in
                l.action == action && (dryRun ? l.result.hasPrefix("dry-run") : results.contains { l.result.hasPrefix($0) })
            }
        }
        var rows: [Row] = []
        var freed = 0.0
        let ended = lines("end-dead-work", ["ended", "force-ended"])
        if !ended.isEmpty {
            let n = ended.reduce(0) { $0 + $1.int("processes") }
            rows.append(Row("Ended dead work", sub: "Bulk runs whose session had gone", figure: Words.count(n, "process", "processes"), quiet: dryRun))
        }
        let quit = lines("quit-apps", ["quit"]).flatMap { $0.fields["quit"] as? [String] ?? [] }
        if !quit.isEmpty {
            rows.append(Row("Asked apps to quit", sub: quit.joined(separator: ", "), figure: Words.count(quit.count, "app"), quiet: dryRun))
        }
        let lowered = lines("lower-bulk", ["lowered"]).reduce(0) { $0 + $1.int("processes") }
        if lowered > 0 {
            rows.append(Row("Lowered bulk work", sub: "Lowest priority, efficiency cores", figure: Words.count(lowered, "process", "processes"), quiet: dryRun))
        }
        let paused = lines("pause-bulk", ["paused"]).count
        if paused > 0 {
            rows.append(Row("Paused bulk work", sub: "Newest first, whole runs", figure: Words.count(paused, "run"), quiet: dryRun))
        }
        let leftover = lines("end-leftover-tests", ["ended", "asked to stop"])
        if !leftover.isEmpty {
            let n = leftover.reduce(0) { $0 + $1.list("runs").count }
            let mb = leftover.reduce(0.0) { $0 + Double($1.int("freedMemMb")) }
            freed += mb
            rows.append(Row("Ended leftover test runs", sub: "\(Words.count(n, "run")) whose Claude session had ended", figure: Words.megabytes(mb), quiet: dryRun))
        }
        let idle = lines("end-idle-tool-servers", ["ended", "asked to stop"])
        if !idle.isEmpty {
            let n = idle.reduce(0) { $0 + $1.list("runs").count }
            let mb = idle.reduce(0.0) { $0 + Double($1.int("freedMemMb")) }
            freed += mb
            rows.append(Row("Ended idle tool servers", sub: "\(Words.count(n, "copy", "copies")) that never connected", figure: Words.megabytes(mb), quiet: dryRun))
        }
        for restart in lines("fseventsd-restart", ["restarted"]) {
            let mb = Double(max(0, restart.int("beforeMb") - restart.int("afterMb")))
            freed += mb
            rows.append(Row("Restarted the file watcher", sub: "It had grown to \(restart.int("beforeMb")) MB", figure: Words.megabytes(mb), quiet: dryRun, id: "fs\(restart.at.timeIntervalSince1970)"))
        }
        if let asked = lines("trash-panda", ["started", "already-running"]).last {
            // Trash Panda's own history says what that cleanup gave back, once it has ended.
            let ran = trash.last { $0.by == "virama" && $0.finishedAt != nil && abs(($0.startedAt ?? .distantPast).timeIntervalSince(asked.at)) < 60 }
            let gained = ran?.freedBytes ?? 0
            let figure = gained > 0 ? "\(DiskPanel.cleared(gained)) disk" : ran == nil ? "Started" : "Nothing to clear"
            rows.append(Row("Asked Trash Panda to clean", sub: "Old project copies", figure: figure, quiet: gained == 0))
        }
        if dryRun {
            // Nothing happened, so each row is the step and its figure alone.
            let order = ["Lowered bulk work", "Paused bulk work", "Ended dead work"]
            func rank(_ row: Row) -> Int { return order.firstIndex(of: row.title) ?? order.count }
            rows = rows.map { row in
                var short = row
                short.sub = ""
                return short
            }.sorted { rank($0) < rank($1) }
        }
        return (rows, freed)
    }

    static func holders(_ report: LogLine, memory: Bool, lowered: Bool = false) -> Block {
        if memory {
            var rows = report.list("topMemory").prefix(3).map { p -> Row in
                Row(p["program"] as? String ?? "", sub: p["bulk"] as? Bool == true ? "Bulk work" : "Never touched",
                    figure: Words.megabytes(number(p["memMb"]) ?? 0))
            }
            for s in report.list("toolServers").prefix(2) {
                let never = integer(s["neverConnected"]) ?? 0
                let tail = never > 0 ? ", \(never) never connected" : " \u{B7} never touched"
                rows.append(Row("\(s["program"] as? String ?? "") tool server", sub: "\(integer(s["copies"]) ?? 0) copies\(tail)",
                                figure: Words.megabytes(number(s["memMb"]) ?? 0)))
            }
            return Block("Most memory now", rows: rows)
        }
        var rows = report.list("bulkRuns").prefix(2).map { r -> Row in
            Row(r["run"] as? String ?? "", sub: "\(lowered ? "Lowered" : "Bulk work") \u{B7} \(Words.count(integer(r["processes"]) ?? 0, "process", "processes"))",
                figure: "\(integer(r["cpu"]) ?? 0)%")
        }
        for p in report.list("topPrograms") where rows.count < 3 && p["bulk"] as? Bool != true {
            rows.append(Row(p["program"] as? String ?? "", sub: "Never touched", figure: "\(integer(p["cpu"]) ?? 0)%"))
        }
        return Block("Most CPU now", rows: rows)
    }

    static func chart(_ log: [LogLine], live: Live, held: Int, now: Date, zone: TimeZone) -> CpuChart? {
        let span: TimeInterval = 7200
        let start = now.addingTimeInterval(-span)
        let x = { (d: Date) -> Double in max(0, d.timeIntervalSince(start) / span) }
        let points = log.filter { $0.action == "reading" && $0.at >= start }.map { CpuChart.Point(x: x($0.at), y: Double($0.int("cpu10s"))) }
        guard points.count > 1 else { return nil }
        var spells: [CpuChart.Spell] = []
        var from: Date?
        var paused = 0
        var total = 0
        for l in log where l.at >= start {
            if l.action == "verdict" {
                if l.string("verdict") == "hot" {
                    from = l.at
                    paused = 0
                } else if let f = from {
                    spells.append(.init(from: x(f), to: x(l.at), paused: paused))
                    from = nil
                }
            }
            if l.action == "pause-bulk" && l.result == "paused" {
                paused += 1
                total += 1
            }
        }
        if let f = from { spells.append(.init(from: x(f), to: 1, paused: paused)) }
        let right = total == 0 ? "No runs paused" : "\(Words.count(total, "run")) paused" + (held == 0 ? ", all resumed" : "")
        return CpuChart(points: points, spells: spells, highMark: live.highMark, lowMark: live.lowMark,
                        startText: Words.clock(start, zone), endText: Words.clock(now, zone), right: right)
    }

    static func pressureWord(_ level: Int) -> String { return level >= 4 ? "red" : level >= 2 ? "yellow" : "normal" }
    static func trim(_ v: Double) -> String { return v == v.rounded() ? "\(Int(v))" : String(format: "%.1f", v) }

    static func sameDay(_ a: Date, _ b: Date, _ zone: TimeZone) -> Bool {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = zone
        return cal.isDate(a, inSameDayAs: b)
    }
}

/// True when `latest` is a newer x.y.z than `current`.
public func isNewer(_ latest: String, than current: String) -> Bool {
    func parts(_ v: String) -> [Int] {
        let core = v.drop(while: { $0 == "v" }).prefix { $0.isNumber || $0 == "." }
        return core.split(separator: ".").map { Int($0) ?? 0 }
    }
    let a = parts(latest), b = parts(current)
    guard a.count == 3, b.count == 3 else { return false }
    for i in 0..<3 where a[i] != b[i] { return a[i] > b[i] }
    return false
}

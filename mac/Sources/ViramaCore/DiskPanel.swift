import Foundation
import TrashPandaCore

// What the Disk tab says, from Trash Panda's own files, in the approved words.

public typealias TrashLive = TrashPandaCore.Live

/// Everything read from ~/.trash-panda in one pass.
public struct TrashState: Sendable {
    public var live: TrashLive?
    public var history: [Run]
    public var update: UpdateInfo

    public init(live: TrashLive? = nil, history: [Run] = [], update: UpdateInfo = UpdateInfo()) {
        self.live = live
        self.history = history
        self.update = update
    }

    public static func load(dir: URL) -> TrashState {
        return TrashState(live: TrashLive.load(dir: dir), history: History.load(dir: dir), update: UpdateInfo.load(dir: dir))
    }

    /// Trash Panda rewrites its reading often; one this old means it stopped.
    public static let staleAfter: TimeInterval = 3600

    public func isRunning(now: Date) -> Bool {
        guard let at = live?.at else { return false }
        return live!.running || now.timeIntervalSince(at) < Self.staleAfter
    }
}

public enum DiskAction: Equatable, Sendable {
    case cleanNow, add, setUp, useTogether
}

public struct DiskPanel: Equatable, Sendable {
    public enum Level: Equatable, Sendable { case normal, low, critical }

    /// Beside the tab's name.
    public var tab: String
    public var title: String
    public var sub: String
    public var level: Level = .normal
    /// Used share of the disk; nil draws no bar.
    public var used: Double?
    public var graph: Graph?
    public var offerLink = false
    public var say: String?
    public var rows: [Row] = []
    public var button: String?
    public var action: DiskAction = .cleanNow
    public var busy = false
    public var foot = Foot(left: "", right: "")

    /// "−4.1 GB": space given back.
    public static func cleared(_ bytes: Int64) -> String { return "\u{2212}" + Format.gb(bytes) }

    public static func make(trash: TrashState, linked: Bool, log: [LogLine], now: Date, zone: TimeZone) -> DiskPanel {
        guard let live = trash.live else {
            var p = DiskPanel(tab: "Not set up", title: "Disk", sub: "Trash Panda is not on this Mac")
            p.say = "Trash Panda clears files that rebuild themselves when your disk runs low. It never removes your own work. With it, Virama can also free memory faster."
            p.button = "Add Trash Panda"
            p.action = .add
            return p
        }
        guard trash.isRunning(now: now) else {
            let ago = live.at.map { "Trash Panda's last reading was \(Words.duration(now.timeIntervalSince($0))) ago" } ?? "No reading yet"
            var p = DiskPanel(tab: "\u{2014}", title: "Not running", sub: ago)
            p.say = "Its setup is missing or it stopped."
            p.button = "Set up Trash Panda"
            p.action = .setUp
            return p
        }
        let disk = live.disk
        let pct = disk.map { Int($0.freePct.rounded()) }
        let today = Runs.dayTotal(history: trash.history, now: now, zone: zone)
        var p = DiskPanel(tab: pct.map { "\($0)% free" } ?? "", title: disk.map { Format.gb($0.freeBytes) } ?? "Disk", sub: "")
        p.sub = (disk.map { "Free of \(Format.gb($0.totalBytes)) \u{B7} " } ?? "") + "\(Format.gb(today)) cleared today"
        if let disk {
            p.used = 1 - disk.freePct / 100
            if disk.freePct < live.criticalPct {
                p.level = .critical
                p.sub = "Under the critical mark"
            } else if disk.freePct < live.lowPct {
                p.level = .low
                p.sub = "Under the low mark"
            }
        }
        p.button = "Clean now"
        p.foot = Foot(left: trash.update.ready ? "Trash Panda \(trash.update.latest ?? "") is out" : "Trash Panda up to date",
                      right: trash.update.current.map { "Version \($0)" } ?? "")
        // Installed but not linked: the one line that offers the link, and no history.
        if !linked, !live.running, p.level == .normal {
            p.offerLink = true
            p.sub = "\(Format.gb(today)) cleared today"
            return p
        }
        if live.running {
            let freed = cleared(live.run?.freedBytes ?? 0)
            p.tab = "Cleaning"
            p.sub = "Cleaning: \(freed) so far"
            p.button = "Cleaning\u{2026}"
            p.busy = true
            p.rows.append(Row("Now \u{B7} \(trigger(live.run?.by ?? "hand"))", sub: "Rebuildable folders, then old project copies", figure: freed, id: "now"))
        } else if p.level == .normal {
            let graph = Graph.today(history: trash.history, live: live, now: now, zone: zone)
            if graph.points.count > 1 { p.graph = graph }
        }
        if !live.running, p.level != .normal {
            p.rows.append(Row("Next run", sub: "Now: free space is under the low mark", figure: "\u{2014}", quiet: true, id: "next"))
        } else if !live.running, live.scheduleOn, let next = live.nextRunAt {
            let every = live.everySec.map { " \u{B7} " + Runs.everyText($0) } ?? ""
            p.rows.append(Row("Next run", sub: "At \(Words.clock(next, zone))\(every)", figure: "\u{2014}", quiet: true, id: "next"))
        }
        let recent = trash.history.sorted { ($0.shownAt ?? .distantPast) > ($1.shownAt ?? .distantPast) }.prefix(3)
        for (i, run) in recent.enumerated() {
            let gain = !run.preview && run.freedBytes > 0
            let at = (run.startedAt ?? run.finishedAt).map { Words.clock($0, zone) } ?? ""
            var title = Runs.title(run)
            var detail = at
            if run.by == "virama" {
                let why = reason(run, log)
                title = "Asked by Virama" + (why.map { " \u{B7} \($0)" } ?? "")
                if why == "memory short" { detail += " \u{B7} old project copies" }
            }
            p.rows.append(Row(title, sub: detail, figure: gain ? cleared(run.freedBytes) : "Nothing to clear", quiet: !gain, id: "run\(i)"))
        }
        return p
    }

    static func trigger(_ by: String) -> String {
        switch by {
        case "hand": return "by hand"
        case "lowDisk": return "low disk"
        case "virama": return "asked by Virama"
        default: return "scheduled"
        }
    }

    /// Why Virama asked, from its own log line for that start.
    static func reason(_ run: Run, _ log: [LogLine]) -> String? {
        guard let at = run.startedAt,
              let line = log.last(where: { $0.action == "trash-panda" && abs($0.at.timeIntervalSince(at)) < 60 }) else { return nil }
        switch line.string("reason") {
        case "memory-hot": return "memory short"
        case "low-disk": return "low disk"
        case "schedule": return "schedule"
        default: return nil
        }
    }
}

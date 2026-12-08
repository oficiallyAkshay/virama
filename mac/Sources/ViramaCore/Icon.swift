import Foundation
import TrashPandaCore

/// The one menu bar icon for Virama and Trash Panda: one state at a time, the most important one.
/// Order: Hot > Disk critical > Virama off > Runs held > Disk low > Cleaning > Update ready > plain.
public enum IconState: Equatable, Sendable {
    case notSetUp
    case hot(String)
    case diskCritical(Int)
    case unreadable
    case off
    case watchOnly
    case held(Int)
    case diskLow(Int)
    case cleaning(String)
    case update
    case plain

    public var text: String? {
        switch self {
        case .notSetUp: return "Set up"
        case .hot(let what): return what
        case .diskCritical(let p), .diskLow(let p): return "Disk \(p)%"
        case .unreadable: return "?"
        case .off: return "Off"
        case .watchOnly: return "Watch only"
        case .held(let n): return n > 5 ? "\(n) held" : nil
        case .cleaning(let freed): return freed
        case .update: return "Update"
        case .plain: return nil
        }
    }

    /// Small shell cells beside the glyph: one per held run, up to 5.
    public var cells: Int {
        if case .held(let n) = self, n <= 5 { return n }
        return 0
    }

    /// The black capsule.
    public var critical: Bool {
        switch self {
        case .hot, .diskCritical: return true
        default: return false
        }
    }

    public var dimmed: Bool { return self == .off || self == .unreadable }

    public var spoken: String {
        switch self {
        case .held(let n): return "Virama, \(Words.count(n, "run")) held"
        case .hot(let what): return "Virama, hot, \(what)"
        default: return "Virama" + (text.map { ", \($0)" } ?? "")
        }
    }

    public static func make(state: EngineState, trash: TrashState, updateReady: Bool, now: Date) -> IconState {
        if state.reading == .notSetUp { return .notSetUp }
        let live = state.live
        let running = state.reading == .running
        if running, let live, live.hot {
            return .hot(live.pressure >= 2 ? "Memory" : "CPU \(live.cpu)%")
        }
        let disk = trash.isRunning(now: now) ? trash.live?.disk : nil
        let pct = disk.map { Int($0.freePct.rounded()) } ?? 0
        if let disk, let t = trash.live, disk.freePct < t.criticalPct { return .diskCritical(pct) }
        if state.reading == .unreadable { return .unreadable }
        if !running { return .off }
        if live?.dryRun == true { return .watchOnly }
        if !state.paused.isEmpty { return .held(state.paused.count) }
        if let disk, let t = trash.live, disk.freePct < t.lowPct { return .diskLow(pct) }
        if let t = trash.live, t.running { return .cleaning(DiskPanel.cleared(t.run?.freedBytes ?? 0)) }
        return updateReady ? .update : .plain
    }
}

/// The notch island or the pill: one when Virama first steps in, one when the Mac is cool again, one if a
/// held run was lost. Steps in between change only the icon.
public struct Notice: Equatable, Sendable {
    public var title: String
    public var text: String

    public init(title: String, text: String) {
        self.title = title
        self.text = text
    }

    /// The notice for what the log gained since `after`; nil when nothing calls for one.
    public static func make(log: [LogLine], after: Date, live: Live?) -> Notice? {
        let fresh = log.filter { $0.at > after }
        guard let line = fresh.last(where: { $0.action == "verdict" && $0.fields["initial"] == nil }) else { return nil }
        if line.string("verdict") == "hot" {
            if live?.dryRun == true { return nil }
            if line.string("cause") == "memory" { return Notice(title: "Hot", text: "Memory is short") }
            return Notice(title: "Hot", text: "CPU \(line.int("cpu"))% \u{B7} pausing test runs")
        }
        guard let start = log.last(where: { $0.action == "verdict" && $0.string("verdict") == "hot" && $0.at < line.at }) else {
            return nil
        }
        let resumed = log.filter { $0.action == "resume" && $0.at >= start.at && $0.result != "dry-run" }
        let lost = resumed.filter { $0.fields["processes"] != nil && $0.int("processes") == 0 }.count
        if lost > 0 {
            return Notice(title: "Cool again", text: "\(Words.count(lost, "run")) lost: their session ended while paused")
        }
        let held = log.filter { $0.action == "pause-bulk" && $0.at >= start.at && $0.result == "paused" }.count
        let lasted = Words.duration(line.at.timeIntervalSince(start.at))
        return Notice(title: "Cool again", text: held > 0 ? "Held \(Words.count(held, "run")) for \(lasted)" : "Hot for \(lasted)")
    }
}

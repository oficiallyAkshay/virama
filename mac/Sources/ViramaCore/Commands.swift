import Foundation

// Every change goes through the `virama` command. These build the argument lists; the app runs them.

/// The settings the panel shows, read from `virama config`.
public struct Settings: Equatable, Sendable {
    public var highMark = 90
    public var lowMark = 70
    public var holdSec = 30
    public var endOrphans = false
    public var endLeftoverTests = true
    public var fseventsdRestart = true
    public var fseventsdRestartMb = 500
    public var dryRun = false
    public var autoUpdate = false
    public var runTrashPanda = false
    public var metrics = false

    public init() {}

    /// nil when the text is not the settings object.
    public static func parse(_ text: String) -> Settings? {
        guard let o = object(Data(text.utf8)), let high = integer(o["highMark"]) else { return nil }
        var s = Settings()
        s.highMark = high
        s.lowMark = integer(o["lowMark"]) ?? s.lowMark
        s.holdSec = integer(o["holdSec"]) ?? s.holdSec
        s.endOrphans = o["endOrphans"] as? Bool ?? s.endOrphans
        s.endLeftoverTests = o["endLeftoverTests"] as? Bool ?? s.endLeftoverTests
        s.fseventsdRestart = o["fseventsdRestart"] as? Bool ?? s.fseventsdRestart
        s.fseventsdRestartMb = integer(o["fseventsdRestartMb"]) ?? s.fseventsdRestartMb
        s.dryRun = o["dryRun"] as? Bool ?? s.dryRun
        s.autoUpdate = o["autoUpdate"] as? Bool ?? s.autoUpdate
        s.runTrashPanda = o["runTrashPanda"] as? Bool ?? s.runTrashPanda
        s.metrics = o["metrics"] as? Bool ?? s.metrics
        return s
    }
}

public enum Command {
    /// `command` is live.json's, or the one setup installed.
    public static func argv(_ words: [String], command: [String], config: String) -> [String] {
        return command + words + ["--config", config]
    }

    public static func set(_ key: String, _ value: String) -> [String] { return ["config", key, value] }
    public static func set(_ key: String, _ value: Bool) -> [String] { return ["config", key, value ? "true" : "false"] }
    public static func set(_ key: String, _ value: Int) -> [String] { return ["config", key, String(value)] }

    /// The two marks in the order that keeps the low mark under the high mark at every step.
    public static func marks(high: Int, low: Int, from: Settings) -> [[String]] {
        let h = min(max(high, 41), 95)
        let l = min(max(low, 40), h - 1)
        let highFirst = h > from.highMark
        let a = set("highMark", h), b = set("lowMark", l)
        return highFirst ? [a, b] : [b, a]
    }
}

// MARK: setup

public enum Helper: String, CaseIterable, Identifiable, Sendable {
    case claude, cursor, codex

    public var id: String { return rawValue }

    public var name: String {
        switch self {
        case .claude: return "Claude Code"
        case .cursor: return "Cursor"
        case .codex: return "Codex"
        }
    }

    /// The example settings file in the engine for this helper.
    public var example: String {
        switch self {
        case .claude: return "claude-code.json"
        case .cursor: return "cursor-windsurf.json"
        case .codex: return "codex.json"
        }
    }

    /// Places that show the helper is on this Mac, under the home folder or absolute.
    public var traces: [String] {
        switch self {
        case .claude: return [".claude"]
        case .cursor: return ["/Applications/Cursor.app", ".cursor"]
        case .codex: return [".codex"]
        }
    }

    public static func found(home: URL, exists: (String) -> Bool) -> Set<Helper> {
        return Set(allCases.filter { h in
            h.traces.contains { exists($0.hasPrefix("/") ? $0 : home.appendingPathComponent($0).path) }
        })
    }
}

public struct SetupChoices: Equatable, Sendable {
    public var helpers: Set<Helper> = []
    public var trashPanda = true
    public var fileWatcher = true
    public var updates = true
    /// Off until the person chooses it.
    public var counts = false
    public var startAtLogin = true

    public init() {}
}

public enum Setup {
    public static let nodeMajor = 22

    /// Where a Node is usually installed; newest nvm versions first.
    public static func nodeCandidates(home: URL, nvmVersions: [String]) -> [String] {
        let nvm = nvmVersions.sorted { $0.compare($1, options: .numeric) == .orderedDescending }
            .map { home.appendingPathComponent(".nvm/versions/node/\($0)/bin/node").path }
        return ["/opt/homebrew/bin/node", "/usr/local/bin/node", home.appendingPathComponent(".volta/bin/node").path] + nvm
    }

    /// True for the output of `node -p process.versions.node` that Virama can run on.
    public static func goodNode(_ version: String) -> Bool {
        let major = Int(version.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: ".").first ?? "") ?? 0
        return major >= nodeMajor
    }

    /// The lists of every ticked helper's example, joined without repeats.
    public static func lists(_ examples: [Data]) -> [String: String] {
        var out: [String: [String]] = [:]
        var endOrphans = false
        var caps: [String: Int] = [:]
        for data in examples {
            guard let o = object(data) else { continue }
            for key in ["bulk", "neverTouch", "lowerOnly", "lowerOnlyUnder"] {
                for item in o[key] as? [String] ?? [] where !(out[key] ?? []).contains(item) {
                    out[key, default: []].append(item)
                }
            }
            for (k, v) in o["kindCaps"] as? [String: Any] ?? [:] { caps[k] = integer(v) ?? 1 }
            if o["endOrphans"] as? Bool == true { endOrphans = true }
        }
        func json(_ v: Any) -> String {
            let data = (try? JSONSerialization.data(withJSONObject: v, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data()
            return String(decoding: data, as: UTF8.self)
        }
        var settings = out.mapValues { json($0) }
        if !caps.isEmpty { settings["kindCaps"] = json(caps) }
        if endOrphans { settings["endOrphans"] = "true" }
        return settings
    }

    /// The settings setup writes, in an order the engine accepts at every step (bulk before its caps).
    public static func writes(_ choices: SetupChoices, examples: [Data], node: String) -> [[String]] {
        let lists = Setup.lists(examples)
        var out = [Command.set("nodePath", node)]
        for key in ["bulk", "neverTouch", "lowerOnly", "lowerOnlyUnder", "kindCaps", "endOrphans"] {
            if let value = lists[key] { out.append(Command.set(key, value)) }
        }
        out.append(Command.set("runTrashPanda", choices.trashPanda))
        out.append(Command.set("fseventsdRestart", choices.fileWatcher))
        out.append(Command.set("autoUpdate", choices.updates))
        out.append(["config", "metrics", choices.counts ? "on" : "off"])
        return out
    }
}

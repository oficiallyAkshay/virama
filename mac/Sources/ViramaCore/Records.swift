import Foundation

// The engine's files in ~/.virama. Read tolerantly; a value that is not there is never invented.

func object(_ data: Data) -> [String: Any]? {
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}

func number(_ v: Any?) -> Double? { return (v as? NSNumber)?.doubleValue }
func integer(_ v: Any?) -> Int? { return number(v).map { Int($0) } }

/// live.json: the engine's reading, rewritten every check.
public struct Live: Equatable, Sendable {
    public var at: Date
    public var cpu: Int
    public var pressure: Int
    public var hot: Bool
    public var dryRun: Bool
    public var highMark: Int
    public var lowMark: Int
    public var holdSec: Int
    public var memUsedGb: Double?
    public var memTotalGb: Double?
    public var fseventsdMb: Double?
    /// The Node and script that run Virama; nil for an engine too old to name them.
    public var command: [String]?
    public var config: String?
    public var version: String?

    public init(at: Date, cpu: Int = 0, pressure: Int = 1, hot: Bool = false, dryRun: Bool = false,
                highMark: Int = 90, lowMark: Int = 70, holdSec: Int = 30, memUsedGb: Double? = nil,
                memTotalGb: Double? = nil, fseventsdMb: Double? = nil, command: [String]? = nil,
                config: String? = nil, version: String? = nil) {
        self.at = at
        self.cpu = cpu
        self.pressure = pressure
        self.hot = hot
        self.dryRun = dryRun
        self.highMark = highMark
        self.lowMark = lowMark
        self.holdSec = holdSec
        self.memUsedGb = memUsedGb
        self.memTotalGb = memTotalGb
        self.fseventsdMb = fseventsdMb
        self.command = command
        self.config = config
        self.version = version
    }

    public static func parse(_ data: Data) -> Live? {
        guard let o = object(data), let at = Words.date(o["at"]), let cpu = integer(o["cpu"]) else { return nil }
        let mem = o["mem"] as? [String: Any]
        let command = o["command"] as? [String]
        return Live(at: at, cpu: cpu, pressure: integer(o["pressure"]) ?? 1, hot: o["verdict"] as? String == "hot",
                    dryRun: o["dryRun"] as? Bool ?? false, highMark: integer(o["highMark"]) ?? 90,
                    lowMark: integer(o["lowMark"]) ?? 70, holdSec: integer(o["holdSec"]) ?? 30,
                    memUsedGb: number(mem?["usedGb"]), memTotalGb: number(mem?["totalGb"]),
                    fseventsdMb: number((o["fseventsd"] as? [String: Any])?["mb"]),
                    command: command?.isEmpty == false ? command : nil,
                    config: o["config"] as? String, version: o["version"] as? String)
    }
}

/// One entry of paused.json.
public struct PausedRun: Equatable, Identifiable, Sendable {
    public var id: String
    public var label: String
    public var pausedAt: Date
    public var processes: Int
    public var memMb: Double
    /// The pattern whose cap holds it; nil for a run paused for load or by hand.
    public var capKind: String?

    public init(id: String, label: String, pausedAt: Date, processes: Int, memMb: Double, capKind: String? = nil) {
        self.id = id
        self.label = label
        self.pausedAt = pausedAt
        self.processes = processes
        self.memMb = memMb
        self.capKind = capKind
    }

    /// nil when the file cannot be read as a pause record.
    public static func parse(_ data: Data) -> [PausedRun]? {
        guard let o = object(data), let runs = o["runs"] as? [[String: Any]] else { return nil }
        return runs.compactMap { r in
            guard let id = r["id"] as? String, let at = Words.date(r["pausedAt"]) else { return nil }
            return PausedRun(id: id, label: r["label"] as? String ?? "Run", pausedAt: at,
                             processes: (r["procs"] as? [Any])?.count ?? 0, memMb: number(r["memMbAtPause"]) ?? 0,
                             capKind: r["reason"] as? String == "cap" ? r["kind"] as? String ?? "" : nil)
        }
    }
}

/// One line of log.jsonl.
public struct LogLine: @unchecked Sendable {
    public var at: Date
    public var action: String
    /// The parsed line; read only.
    public var fields: [String: Any]

    public var result: String { return fields["result"] as? String ?? "" }
    public func int(_ key: String) -> Int { return integer(fields[key]) ?? 0 }
    public func string(_ key: String) -> String? { return fields[key] as? String }
    public func list(_ key: String) -> [[String: Any]] { return fields[key] as? [[String: Any]] ?? [] }

    public static func parse(_ text: String) -> [LogLine] {
        return text.split(separator: "\n").compactMap { line in
            guard let o = object(Data(line.utf8)), let at = Words.date(o["at"]), let action = o["action"] as? String else { return nil }
            return LogLine(at: at, action: action, fields: o)
        }
    }

    /// The last part of the log: a day of it fits well inside this.
    public static func load(_ url: URL, tailBytes: UInt64 = 1_500_000) -> [LogLine] {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return [] }
        defer { try? handle.close() }
        let size = (try? handle.seekToEnd()) ?? 0
        try? handle.seek(toOffset: size > tailBytes ? size - tailBytes : 0)
        guard let data = try? handle.readToEnd() else { return [] }
        return parse(String(decoding: data, as: UTF8.self))
    }
}

/// Keeps the parsed log, and reads log.jsonl again only when its size has changed or the log was
/// rotated (a new file number).
public final class LogTail {
    private var key: (size: UInt64, file: UInt64)?
    private var lines: [LogLine] = []

    public init() {}

    public func load(_ url: URL) -> [LogLine] {
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        let size = (attributes?[.size] as? NSNumber)?.uint64Value ?? 0
        let file = (attributes?[.systemFileNumber] as? NSNumber)?.uint64Value ?? 0
        if let key, key.size == size, key.file == file { return lines }
        key = (size, file)
        lines = LogLine.load(url)
        return lines
    }
}

/// Everything read from ~/.virama in one pass.
public struct EngineState: Sendable {
    public enum Reading: Equatable, Sendable {
        /// No job and no reading: setup has not run.
        case notSetUp
        case off(last: Date?)
        case unreadable
        case running
    }

    public var reading: Reading
    public var live: Live?
    public var paused: [PausedRun]
    public var log: [LogLine]

    public init(reading: Reading, live: Live? = nil, paused: [PausedRun] = [], log: [LogLine] = []) {
        self.reading = reading
        self.live = live
        self.paused = paused
        self.log = log
    }

    /// A reading older than this means the job stopped.
    public static let staleAfter: TimeInterval = 15

    public static func load(dir: URL, jobInstalled: Bool, now: Date, logTail: LogTail = LogTail()) -> EngineState {
        let log = logTail.load(dir.appendingPathComponent("log.jsonl"))
        let liveData = try? Data(contentsOf: dir.appendingPathComponent("live.json"))
        let live = liveData.flatMap { Live.parse($0) }
        let pausedData = try? Data(contentsOf: dir.appendingPathComponent("paused.json"))
        let paused = pausedData.flatMap { PausedRun.parse($0) }
        if liveData == nil { return EngineState(reading: jobInstalled ? .off(last: nil) : .notSetUp, log: log) }
        // Never "all clear" on a failed read.
        if live == nil || (pausedData != nil && paused == nil) {
            return EngineState(reading: .unreadable, live: live, log: log)
        }
        let stale = now.timeIntervalSince(live!.at) > staleAfter
        return EngineState(reading: stale ? .off(last: live!.at) : .running, live: live, paused: paused ?? [], log: log)
    }
}

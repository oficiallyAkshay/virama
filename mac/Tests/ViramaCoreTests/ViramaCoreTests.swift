import Foundation
import Testing
import TrashPandaCore
@testable import ViramaCore

let zone = TimeZone(identifier: "UTC")!
let now = Words.date("2026-12-06T18:08:00.000Z")!

func ago(_ s: Double) -> Date { return now.addingTimeInterval(-s) }

func lines(_ items: [(Double, String)]) -> [LogLine] {
    let f = ISO8601DateFormatter()
    return LogLine.parse(items.map { "{\"at\":\"\(f.string(from: ago($0.0)))\",\($0.1)}" }.joined(separator: "\n"))
}

func live(cpu: Int = 30, hot: Bool = false, pressure: Int = 1, dryRun: Bool = false) -> ViramaCore.Live {
    return ViramaCore.Live(at: now, cpu: cpu, pressure: pressure, hot: hot, dryRun: dryRun, version: "0.1.0")
}

func run(_ l: ViramaCore.Live, _ paused: [PausedRun] = [], _ log: [LogLine] = []) -> EngineState {
    return EngineState(reading: .running, live: l, paused: paused, log: log)
}

func paused(_ id: String, cap: Bool = false) -> PausedRun {
    return PausedRun(id: id, label: "atlas \u{B7} npm test", pausedAt: ago(120), processes: 4, memMb: 146, capKind: cap ? "x" : nil)
}

@Suite struct WordsTests {
    @Test func everyLabelIsSentenceCase() {
        #expect(Words.label("nothing to clear") == "Nothing to clear")
        #expect(Words.label("FREE SPACE") == "Free space")
        #expect(Words.label("atlas \u{B7} npm test") == "Atlas \u{B7} npm test")
        #expect(Words.label("CPU over 90%") == "CPU over 90%")
    }

    @Test func durationsAndSizes() {
        #expect(Words.duration(41) == "41 s")
        #expect(Words.duration(161, exact: true) == "2 min 41 s")
        #expect(Words.duration(161) == "2 min")
        #expect(Words.megabytes(752) == "752 MB")
        #expect(Words.megabytes(1946) == "1.9 GB")
    }
}

@Suite struct RecordsTests {
    @Test func liveReadsTheCommandAndTheSettingsFile() throws {
        let json = """
        {"at":"2026-12-06T18:08:00.123Z","cpu":34,"pressure":1,"verdict":"cool","command":["/n/node","/a/bin/virama.mjs"],
         "config":"/h/.virama/config.json","version":"0.1.0","mem":{"usedGb":8.4,"totalGb":16},"highMark":85}
        """
        let l = try #require(ViramaCore.Live.parse(Data(json.utf8)))
        #expect(l.command == ["/n/node", "/a/bin/virama.mjs"])
        #expect(l.config == "/h/.virama/config.json")
        #expect(l.highMark == 85)
        #expect(!l.hot)
        #expect(ViramaCore.Live.parse(Data("{broken".utf8)) == nil)
    }

    @Test func aDamagedFileIsNeverAllClear() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("virama-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        #expect(EngineState.load(dir: dir, jobInstalled: false, now: now).reading == .notSetUp)
        #expect(EngineState.load(dir: dir, jobInstalled: true, now: now).reading == .off(last: nil))
        try Data("{\"at\":\"2026-12-06T18:07:59Z\",\"cpu\":1}".utf8).write(to: dir.appendingPathComponent("live.json"))
        #expect(EngineState.load(dir: dir, jobInstalled: true, now: now).reading == .running)
        try Data("nope".utf8).write(to: dir.appendingPathComponent("paused.json"))
        #expect(EngineState.load(dir: dir, jobInstalled: true, now: now).reading == .unreadable)
        try FileManager.default.removeItem(at: dir.appendingPathComponent("paused.json"))
        let later = now.addingTimeInterval(240)
        if case .off = EngineState.load(dir: dir, jobInstalled: true, now: later).reading {} else { Issue.record("a stale reading is off") }
    }

    @Test func anUnchangedLogIsNotParsedAgain() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("virama-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("log.jsonl")
        try Data("{\"at\":\"2026-12-06T18:07:00Z\",\"action\":\"pause\"}\n".utf8).write(to: url)
        let tail = LogTail()
        #expect(tail.load(url).map(\.action) == ["pause"])
        // Same file, same size: the parsed lines are kept, so the new words in it are not read.
        let same = try FileHandle(forWritingTo: url)
        try same.write(contentsOf: Data("{\"at\":\"2026-12-06T18:07:00Z\",\"action\":\"lower\"}\n".utf8))
        try same.close()
        #expect(tail.load(url).map(\.action) == ["pause"])
        let handle = try FileHandle(forWritingTo: url)
        try handle.seekToEnd()
        try handle.write(contentsOf: Data("{\"at\":\"2026-12-06T18:07:30Z\",\"action\":\"resume\"}\n".utf8))
        try handle.close()
        #expect(tail.load(url).map(\.action) == ["lower", "resume"])
    }
}

@Suite struct LoadPanelTests {
    func panel(_ state: EngineState, latest: String? = nil) -> LoadPanel {
        return LoadPanel.make(state: state, now: now, zone: zone, latest: latest)
    }

    @Test func coolWithNothingHeldKeepsItsGreyButton() {
        let p = panel(run(live()))
        #expect(p.title == "Cool")
        #expect(p.button?.title == "Nothing held")
        #expect(p.button?.enabled == false)
        #expect(p.foot.left == "Up to date")
    }

    @Test func aRunHeldByItsCapIsNotResumed() {
        let p = panel(run(live(), [paused("1"), paused("2", cap: true)]))
        #expect(p.button?.title == "Resume all 1 now")
        #expect(p.held == 2)
        #expect(p.blocks.first?.title == "Held")
        #expect(p.blocks.first?.rows.first?.title == "Atlas \u{B7} npm test")
    }

    @Test func hotSumsTheStepsOfThisSpell() {
        let log = lines([
            (900, "\"action\":\"pause-bulk\",\"result\":\"paused\""),
            (100, "\"action\":\"verdict\",\"verdict\":\"hot\",\"cause\":\"cpu\""),
            (90, "\"action\":\"lower-bulk\",\"result\":\"lowered\",\"processes\":46"),
            (80, "\"action\":\"pause-bulk\",\"result\":\"paused\""),
        ])
        let p = panel(run(live(cpu: 100, hot: true), [paused("1")], log))
        #expect(p.title == "Hot")
        #expect(p.badge == .hot)
        #expect(p.blocks.first?.rows.map { $0.figure } == ["46 processes", "1 run"])
        #expect(p.meters.first?.red == true)
        #expect(p.banner == nil)
    }

    @Test func endedIdleToolServersAreAStepWithTheMemoryFreed() {
        let log = lines([
            (30, "\"action\":\"verdict\",\"verdict\":\"hot\",\"cause\":\"memory\""),
            (10, "\"action\":\"end-idle-tool-servers\",\"result\":\"ended\",\"freedMemMb\":300,\"runs\":[{},{}]"),
        ])
        let row = panel(run(live(hot: true, pressure: 2), [], log)).blocks.first?.rows.first
        #expect(row?.title == "Ended idle tool servers")
        #expect(row?.sub == "2 copies that never connected")
        #expect(row?.figure == "300 MB")
    }

    @Test func hotLeavesTheHeldListToTheCellsAndNamesWhatTrashPandaCleared() {
        let log = lines([
            (100, "\"action\":\"verdict\",\"verdict\":\"hot\",\"cause\":\"cpu\""),
            (90, "\"action\":\"trash-panda\",\"result\":\"started\""),
        ])
        let hot = run(live(cpu: 100, hot: true), [paused("1")], log)
        let ran = Run(by: "virama", startedAt: ago(89), finishedAt: ago(80), freedBytes: 3_200_000_000)
        let p = LoadPanel.make(state: hot, now: now, zone: zone, trash: [ran])
        #expect(p.held == 1)
        #expect(!p.blocks.contains { $0.title == "Held" })
        #expect(p.blocks.first?.rows.first?.figure.hasSuffix(" disk") == true)
        #expect(panel(hot).blocks.first?.rows.first?.figure == "Started")
    }

    @Test func aDayWithNoHotSpellDoesNotCountToZero() {
        #expect(panel(run(live())).sub == "Nothing held")
    }

    @Test func hotWithNothingToPauseSaysWhy() {
        let log = lines([(30, "\"action\":\"verdict\",\"verdict\":\"hot\",\"cause\":\"cpu\""), (10, "\"action\":\"pause-bulk\",\"result\":\"no pausable run\"")])
        #expect(panel(run(live(cpu: 96, hot: true), [], log)).bannerTitle == "Nothing to pause.")
    }

    @Test func watchOnlyShowsGreyFiguresAndOneWayOut() {
        let log = lines([(60, "\"action\":\"verdict\",\"verdict\":\"hot\""), (30, "\"action\":\"lower-bulk\",\"result\":\"dry-run\",\"processes\":4")])
        let p = panel(run(live(hot: true, dryRun: true), [], log))
        #expect(p.title == "Watch only")
        #expect(p.blocks.first?.rows.allSatisfy { $0.quiet } == true)
        #expect(p.button?.action == .turnOffWatchOnly)
    }

    @Test func offUnreadableAndUpdate() {
        #expect(panel(EngineState(reading: .off(last: ago(240)))).sub == "Last reading 4 min ago")
        #expect(panel(EngineState(reading: .unreadable)).button?.action == .openLog)
        #expect(panel(run(live()), latest: "0.2.0").foot.left == "Virama 0.2.0 is out")
        #expect(panel(run(live()), latest: "0.1.0").foot.updateButton == false)
    }
}

@Suite struct IconTests {
    func trash(free: Int64, running: Bool = false) -> TrashState {
        return TrashState(live: TrashLive(at: now, running: running, disk: Disk(freeBytes: free, totalBytes: 100), command: ["x"]))
    }

    @Test func oneStateAtATimeInTheAgreedOrder() {
        let hot = run(live(cpu: 100, hot: true), [paused("1")])
        let held = run(live(), [paused("1"), paused("2")])
        let off = EngineState(reading: .off(last: nil))
        func icon(_ s: EngineState, _ t: TrashState = TrashState(), update: Bool = false) -> IconState {
            return IconState.make(state: s, trash: t, updateReady: update, now: now)
        }
        #expect(icon(hot, trash(free: 5)) == .hot("CPU 100%"))
        #expect(icon(off, trash(free: 5)) == .diskCritical(5))
        #expect(icon(off, trash(free: 15)) == .off)
        #expect(icon(held, trash(free: 15)) == .held(2))
        #expect(icon(run(live()), trash(free: 15, running: true)) == .diskLow(15))
        #expect(icon(run(live()), trash(free: 50, running: true), update: true) == .cleaning("\u{2212}0 GB"))
        #expect(icon(run(live()), trash(free: 50), update: true) == .update)
        #expect(icon(run(live()), trash(free: 50)) == .plain)
        #expect(IconState.held(6).text == "6 held")
        #expect(IconState.held(5).cells == 5)
    }

    @Test func noticesOnlyForTheFirstStepInTheCoolAndALostRun() {
        let hot = lines([(60, "\"action\":\"verdict\",\"verdict\":\"hot\",\"cause\":\"cpu\",\"cpu\":97")])
        #expect(Notice.make(log: hot, after: ago(90), live: live())?.title == "Hot")
        #expect(Notice.make(log: hot, after: ago(30), live: live()) == nil)
        let lost = lines([
            (400, "\"action\":\"verdict\",\"verdict\":\"hot\""),
            (100, "\"action\":\"resume\",\"processes\":0"),
            (50, "\"action\":\"verdict\",\"verdict\":\"cool\""),
        ])
        #expect(Notice.make(log: lost, after: ago(90), live: live())?.text.contains("lost") == true)
    }
}

@Suite struct DiskPanelTests {
    @Test func missingStoppedAndApart() {
        #expect(DiskPanel.make(trash: TrashState(), linked: false, log: [], now: now, zone: zone).action == .add)
        let old = TrashState(live: TrashLive(at: ago(7200), command: ["x"]))
        #expect(DiskPanel.make(trash: old, linked: true, log: [], now: now, zone: zone).title == "Not running")
        let fine = TrashState(live: TrashLive(at: now, disk: Disk(freeBytes: 27, totalBytes: 100), command: ["x"]),
                              history: [Run(by: "virama", startedAt: ago(60), finishedAt: ago(50))])
        let log = lines([(60, "\"action\":\"trash-panda\",\"reason\":\"memory-hot\"")])
        let apart = DiskPanel.make(trash: fine, linked: false, log: log, now: now, zone: zone)
        #expect(apart.offerLink)
        #expect(apart.rows.isEmpty)
        #expect(apart.sub == "0 GB cleared today")
        let p = DiskPanel.make(trash: fine, linked: true, log: log, now: now, zone: zone)
        #expect(p.tab == "27% free")
        #expect(p.rows.contains { $0.title == "Asked by Virama \u{B7} memory short" && $0.figure == "Nothing to clear" })
        #expect(p.rows.contains { $0.sub.hasSuffix("old project copies") })
    }

    @Test func theFreeShareIsTheNearestWholePercent() {
        let state = TrashState(live: TrashLive(at: now, disk: Disk(freeBytes: 799, totalBytes: 10_000), command: ["x"]))
        #expect(DiskPanel.make(trash: state, linked: true, log: [], now: now, zone: zone).tab == "8% free")
    }
}

@Suite struct CommandTests {
    @Test func everyChangeIsAViramaCommandWithItsSettingsFile() {
        #expect(Command.argv(["resume"], command: ["n", "v"], config: "/c") == ["n", "v", "resume", "--config", "/c"])
        var from = ViramaCore.Settings()
        from.highMark = 60
        from.lowMark = 50
        #expect(Command.marks(high: 90, low: 70, from: from).first == ["config", "highMark", "90"])
        #expect(Command.marks(high: 55, low: 45, from: from).first == ["config", "lowMark", "45"])
    }

    @Test func settingsReadBack() {
        #expect(ViramaCore.Settings.parse("{\"highMark\":85,\"dryRun\":true}")?.dryRun == true)
        #expect(ViramaCore.Settings.parse("nope") == nil)
    }

    @Test func setupWritesTheChoicesAndKeepsCountsOffUntilChosen() {
        let example = Data("{\"bulk\":[\"npm test\"],\"neverTouch\":[\"codex\"],\"endOrphans\":true}".utf8)
        let writes = Setup.writes(SetupChoices(), examples: [example, example], node: "/n/node")
        #expect(writes.first == ["config", "nodePath", "/n/node"])
        #expect(writes.contains(["config", "bulk", "[\"npm test\"]"]))
        #expect(writes.contains(["config", "autoUpdate", "true"]))
        #expect(writes.last == ["config", "metrics", "off"])
    }

    @Test func nodeAndHelpers() {
        #expect(Setup.goodNode("22.1.0\n"))
        #expect(!Setup.goodNode("20.9.0"))
        let found = Helper.found(home: URL(fileURLWithPath: "/h")) { $0 == "/h/.claude" || $0 == "/Applications/Cursor.app" }
        #expect(found == [.claude, .cursor])
    }
}

@Suite struct SpotlightTests {
    let home = "/Users/user"
    func facts(real: [String: String] = [:], files: Set<String> = [], owners: [String: UInt32] = [:]) -> Spotlight.FileFacts {
        return Spotlight.FileFacts(realPath: { real[$0] ?? $0 }, isFolder: { !files.contains($0) }, owner: { owners[$0] ?? 501 })
    }

    @Test func theHelperAddsOnlyTheCallersOwnRealFoldersUnderHome() {
        let fs = facts(real: ["/Users/user/link": "/Users/user/code"], files: ["/Users/user/file"], owners: ["/Users/user/root": 0])
        #expect(Spotlight.refusal("/Users/user/code", home: home, uid: 501, fs: fs) == nil)
        #expect(Spotlight.refusal("/Users/user", home: home, uid: 501, fs: fs) == "not under the home folder")
        #expect(Spotlight.refusal("/Users/user/", home: home, uid: 501, fs: fs) == "not a full path")
        #expect(Spotlight.refusal("/Users/users/code", home: home, uid: 501, fs: fs) == "not under the home folder")
        #expect(Spotlight.refusal("/usr", home: home, uid: 501, fs: fs) == "not under the home folder")
        #expect(Spotlight.refusal("code", home: home, uid: 501, fs: fs) == "not a full path")
        #expect(Spotlight.refusal("/Users/user/code\n/usr", home: home, uid: 501, fs: fs) == "not a full path")
        #expect(Spotlight.refusal("/Users/user/link", home: home, uid: 501, fs: fs) == "not a real path")
        #expect(Spotlight.refusal("/Users/user/file", home: home, uid: 501, fs: fs) == "not a folder")
        #expect(Spotlight.refusal("/Users/user/root", home: home, uid: 501, fs: fs) == "not yours")
    }

    @Test func theRulesHoldOnRealFolders() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("virama-spot-\(UUID().uuidString)")
        let real = try #require(Spotlight.FileFacts.live.realPath(FileManager.default.temporaryDirectory.path)) + "/" + dir.lastPathComponent
        try FileManager.default.createDirectory(atPath: real + "/code", withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(atPath: real + "/link", withDestinationPath: real + "/code")
        let uid = getuid()
        #expect(Spotlight.refusal(real + "/code", home: real, uid: uid, fs: .live) == nil)
        #expect(Spotlight.refusal(real + "/link", home: real, uid: uid, fs: .live) == "not a real path")
        #expect(Spotlight.refusal(real + "/gone", home: real, uid: uid, fs: .live) == "not a real path")
        #expect(Spotlight.refusal(real + "/code", home: real, uid: uid + 1, fs: .live) == "not yours")
    }

    @Test func onlyTheViramaAppOfTheSameTeamMayCall() {
        #expect(Spotlight.callerRequirement(team: "AB12CD34EF") == "anchor apple generic and identifier \"io.github.virama.app\" and certificate leaf[subject.OU] = \"AB12CD34EF\"")
        #expect(Spotlight.callerRequirement(team: nil) == nil)
        #expect(Spotlight.callerRequirement(team: "") == nil)
        #expect(Spotlight.callerRequirement(team: "X\" or true") == nil)
    }

    @Test func addingKeepsTheFormatAndEveryOtherExclusion() throws {
        let start = try PropertyListSerialization.data(fromPropertyList: ["Exclusions": ["/by/hand", "/Users/user/kept/"], "Other": 1],
                                                       format: .binary, options: 0)
        let (data, added) = try Spotlight.adding(["/Users/user/kept", "/Users/user/a", "/Users/user/a", "/Users/user/b"], to: start)
        #expect(added == ["/Users/user/a", "/Users/user/b"])
        #expect(try Spotlight.exclusions(data) == ["/by/hand", "/Users/user/kept", "/Users/user/a", "/Users/user/b"])
        #expect(data.starts(with: Data("bplist00".utf8)), "the file stays binary")
        let other = try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any]
        #expect(other?["Other"] as? Int == 1)

        let empty = try PropertyListSerialization.data(fromPropertyList: ["Other": 1], format: .binary, options: 0)
        #expect(try Spotlight.adding(["/Users/user/a"], to: empty).added == ["/Users/user/a"], "a Mac with no list yet gets one")
        #expect(throws: (any Error).self) { try Spotlight.adding(["/x"], to: Data("broken".utf8)) }
    }

    @Test func theUndoRemovesOnlyWhatWasAdded() throws {
        let start = try PropertyListSerialization.data(fromPropertyList: ["Exclusions": ["/by/hand", "/Users/user/a/", "/Users/user/b"]], format: .binary, options: 0)
        let (data, removed) = try Spotlight.removing(["/Users/user/a", "/Users/user/gone"], from: start)
        #expect(removed == ["/Users/user/a"])
        #expect(try Spotlight.exclusions(data) == ["/by/hand", "/Users/user/b"])
    }

    @Test func theStatusCountsAndWarns() {
        var s = SpotlightStatus(mode: .helper, wanted: ["/Users/user/a", "/Users/user/b", "/Users/user/c"], excluded: ["/Users/user/a", "/Users/user/b"])
        #expect(s.summary == "2 folders excluded from Spotlight")
        #expect(s.missing == ["/Users/user/c"])
        #expect(s.warning == nil, "the helper keeps the list updated")
        s.mode = .manual
        #expect(s.warning == "Spotlight still indexes c")
        s.excluded = []
        #expect(s.warning == "Spotlight still indexes a and 2 more")
        s.excluded = ["/Users/user/a", "/Users/user/b", "/Users/user/c"]
        #expect(s.warning == nil)
        #expect(SpotlightStatus(mode: .helper, wanted: ["/x"], excluded: ["/x"]).summary == "1 folder excluded from Spotlight")
        #expect(SpotlightStatus.short("/Users/user/code/app", home: "/Users/user") == "~/code/app")
    }
}

@Suite struct SpotlightHelperDoorTests {
    @Test func theAppCallsOnlyTheHelperOfItsOwnTeam() {
        #expect(Spotlight.helperRequirement(team: "AB12CD34EF") == "anchor apple generic and identifier \"io.github.virama.spotlight\" and certificate leaf[subject.OU] = \"AB12CD34EF\"")
        #expect(Spotlight.helperRequirement(team: nil) == nil)
        #expect(Spotlight.ownTeam() == nil, "a test build is signed ad hoc or not at all")
    }
}

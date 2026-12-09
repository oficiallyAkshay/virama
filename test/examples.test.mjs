// The example settings and one dry-run check of the whole tool: a temporary home folder, no settings of the
// person running the tests, and dry runs only. Layer one starts the real virama command with each example file.
// Layer two drives the guarded paths through the daemon with fake readings and a fake system, because a cool
// test machine never turns hot within seconds: every path must log dry-run, and the fake system receives no signal.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.mjs";
import { createDaemon } from "../src/daemon.mjs";
import { parsePs } from "../src/proc.mjs";

const dir = new URL("../examples/", import.meta.url).pathname;
const bin = new URL("../bin/virama.mjs", import.meta.url).pathname;
const examples = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
const raw = (f) => JSON.parse(readFileSync(join(dir, f), "utf8"));

function home() {
	const h = mkdtempSync(join(tmpdir(), "virama-whole-"));
	mkdirSync(join(h, ".virama"));
	return h;
}

test("an example for Claude Code, Codex, and Cursor or Windsurf fleets; each passes resolveConfig", () => {
	assert.deepEqual(examples, ["claude-code.json", "codex.json", "cursor-windsurf.json"]);
	for (const f of examples) {
		const c = resolveConfig(raw(f), { home: "/h" });
		assert.ok(c.bulkRe.length > 0, `${f} names bulk work`);
		assert.equal(c.dryRun, false, `${f} acts for real once the person runs it`);
		// Every fleet's test runner is bulk work.
		assert.ok(c.bulkRe.some((re) => re.test("node --test")), `${f}: node --test`);
		assert.ok(c.bulkRe.some((re) => re.test("/opt/homebrew/bin/npm test")), `${f}: npm test`);
	}
});

// A preload ends a dry run once its first check logs a verdict, with a normal exit: no set wait.
const endAfterFirstCheck = `--import=data:text/javascript,${encodeURIComponent(`import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
	const append = fs.appendFileSync;
	fs.appendFileSync = (path, text, ...rest) => { append(path, text, ...rest); if (String(text).includes('"action":"verdict"')) setImmediate(() => process.exit(0)); };
	syncBuiltinESMExports();`)}`;

test("the virama command runs each example as a dry run in an empty home folder: no lock, no verdict, no pause record", () => {
	for (const f of examples) {
		const h = home();
		const config = join(h, f);
		copyFileSync(join(dir, f), config);
		const r = spawnSync(process.execPath, [endAfterFirstCheck, bin, "run", "--config", config, "--dry-run"], { encoding: "utf8", env: { ...process.env, HOME: h }, timeout: 20_000 });
		assert.equal(r.status, 0, `${f}: ${r.stderr}`);
		const lines = readFileSync(join(h, ".virama", "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.deepEqual(lines.filter((l) => l.action === "start").map((l) => l.dryRun), [true], f);
		assert.equal(lines.some((l) => l.action === "error"), false, `${f}: ${JSON.stringify(lines)}`);
		assert.equal(JSON.parse(readFileSync(join(h, ".virama", "live.json"), "utf8")).dryRun, true, f);
		for (const file of ["virama.pid", "verdict", "paused.json", "update.json"]) assert.equal(existsSync(join(h, ".virama", file)), false, `${f}: ${file}`);
		assert.equal(existsSync(join(h, ".trash-panda", "in-charge.json")), false, f);
	}
});

const OLD = "Wed Nov 25 21:00:00 2026";
const NEWER = "Wed Nov 25 21:05:00 2026";

// One Mac's process table: a live session's test run, an orphaned npm run, a leftover test run of an ended
// session (a shell adopted by launchd above it), and two plugin test runs for the per-kind cap.
const procs = parsePs(
	[
		`40 1 S 1.0 1024 ${OLD} /opt/claude`,
		`50 40 S 1.0 1024 ${OLD} /bin/zsh -c run-tests`,
		`200 50 S 95.0 102400 ${NEWER} node --test suite`,
		`201 200 S 90.0 102400 ${NEWER} node /x/a.test.mjs`,
		`300 1 S 5.0 51200 ${OLD} npm test`,
		`100 1 S 0.0 1024 ${OLD} /bin/zsh -c old-tests`,
		`101 100 S 1.0 204800 ${OLD} node --test leftover`,
		`400 40 S 5.0 1024 ${OLD} claude plugin test a`,
		`410 40 S 5.0 1024 ${NEWER} claude plugin test b`,
	].join("\n"),
);

/** A system that records every call and does nothing: log show answers from a file, as the real one would. */
function fakeSys() {
	const calls = { signal: [], lower: [], quitApp: [], run: [] };
	const sys = {
		signal: (pid, sig) => (calls.signal.push([pid, sig]), true),
		lower: (pids) => calls.lower.push(pids),
		quitApp: (name) => (calls.quitApp.push(name), "quit"),
		openApps: (names) => names,
		terminalBusy: () => false,
		cwdOf: () => new Map(),
		launchdPids: () => new Set([1]),
		// The leftover run and its shell carry the marks of one session whose process has ended.
		owners: () => new Map([100, 101].map((pid) => [pid, { pid: 4242, session: "ended-session" }])),
		wait: async () => {},
		run(argv, { outFile, onExit = () => {} } = {}) {
			calls.run.push(argv.join(" "));
			if (outFile) writeFileSync(outFile, "");
			onExit(0);
			return true;
		},
	};
	return { sys, calls };
}

test("each example, with every feature on and dryRun on: every guarded path logs dry-run and no signal is sent", async () => {
	for (const f of examples) {
		const h = home();
		mkdirSync(join(h, ".trash-panda"));
		// trash-panda's live file: its schedule is due, so a cleanup start is due at the first check.
		writeFileSync(join(h, ".trash-panda", "live.json"), JSON.stringify({ state: "idle", at: OLD, marks: { lowPct: 20, criticalPct: 10 }, triggers: { schedule: true, lowDisk: true }, nextRunAt: "2026-01-01T00:00:00Z" }));
		const script = ["/usr/local/bin/quiet-mode.sh"];
		const cfg = resolveConfig(
			{ ...raw(f), dryRun: true, runTrashPanda: true, endOrphans: true, deadWorkCommand: ["zclean", "--yes"], quitApps: ["Music"], onHot: script, onCPUHot: script, onRAMHot: script },
			{ home: h },
		);
		const { sys, calls } = fakeSys();
		const lines = [];
		let t = Date.parse("2026-12-01T12:00:00Z");
		let reading = { cpu: 20, level: 1 }; // cool first: the first reading of a life runs no script
		const d = createDaemon(cfg, {
			log: (l) => lines.push(l),
			sys,
			getuid: () => 501,
			readProcesses: () => procs,
			readCpu: () => reading.cpu,
			readPressure: () => ({ level: reading.level, ok: true }),
			readSwap: () => 40,
			readMemory: () => null,
			readDisk: () => ({ freePct: 50, freeBytes: 1e11 }),
			readTop: async () => "PID COMMAND MEM\n14256 fseventsd 900M\n", // the daemon's one top reader
			openFiles: async () => new Map(),
			now: () => t,
			mono: () => t,
		});
		// One check a second, with the event loop free between checks, as under the daemon's timer.
		const run = async (sec) => {
			for (let i = 0; i < sec; i++) {
				d.check();
				t += 1000;
				await new Promise((done) => setImmediate(done));
			}
		};
		await run(1);
		// A real cleanup moves the schedule on; without that, the schedule would stay due and come first.
		writeFileSync(join(h, ".trash-panda", "live.json"), JSON.stringify({ state: "idle", at: OLD, marks: { lowPct: 20, criticalPct: 10 }, triggers: { schedule: true, lowDisk: true }, nextRunAt: "2027-01-01T00:00:00Z" }));
		reading = { cpu: 99, level: 1 };
		await run(79); // hot CPU: the four steps, one per actSec
		reading = { cpu: 20, level: 4 }; // the same hot spell turns to memory: the leftover lever and a worktrees cleanup
		await run(200);

		const dry = new Set(lines.filter((l) => String(l.result).startsWith("dry-run")).map((l) => l.action));
		const want = ["end-dead-work", "quit-apps", "lower-bulk", "pause-bulk", "end-leftover-tests", "trash-panda", "script", "fseventsd-restart"];
		if (Object.keys(cfg.kindCaps).length) want.push("cap-pause");
		assert.deepEqual(want.filter((a) => !dry.has(a)), [], `${f}: paths that did not log dry-run`);
		assert.ok(lines.some((l) => l.action === "verdict" && l.verdict === "hot" && l.cause === "cpu"), f);
		// The ended session's run is found (one process, 200 MB); the live session's run is kept.
		const lever = lines.find((l) => l.action === "end-leftover-tests");
		assert.deepEqual([lever.runs, lever.kept], [[{ run: "node", processes: 1, memMb: 200 }], { "its session is live": 1 }], f);
		assert.deepEqual(lines.filter((l) => l.action === "trash-panda").map((l) => [l.reason, l.only ?? null]), [["schedule", null], ["memory-hot", "worktrees"]], f);
		assert.deepEqual(lines.filter((l) => l.action === "script").map((l) => l.event), ["cpu-hot", "hot", "ram-hot"], f);
		// The fake system: no signal, no lowering, no app asked to quit, and only the one read-only command runs.
		assert.deepEqual(calls.signal, [], f);
		assert.deepEqual(calls.lower, [], f);
		assert.deepEqual(calls.quitApp, [], f);
		assert.deepEqual([...new Set(calls.run.map((c) => c.split(" ")[0]))].sort(), ["log"], f);
		for (const file of ["verdict", "paused.json"]) assert.equal(existsSync(join(h, ".virama", file)), false, `${f}: ${file}`);
		assert.equal(existsSync(join(h, ".trash-panda", "in-charge.json")), false, f);
	}
});

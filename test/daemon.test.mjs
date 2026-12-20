import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.mjs";
import { createDaemon as realDaemon, hotReport, makeLogger } from "../src/daemon.mjs";
import { parsePs } from "../src/proc.mjs";
import { writeRecord } from "../src/record.mjs";

// A stand-in sysctl reading, as for CPU and pressure: no test starts a sysctl process.
const createDaemon = (cfg, deps) => realDaemon(cfg, { readSysctl: () => new Map(), ...deps });

const T = "Wed Nov 25 21:00:00 2026";
const ps = (rows) => parsePs(rows.map(([pid, ppid, cpu, cmd]) => `${pid} ${ppid} S ${cpu} ${T} ${cmd}`).join("\n"));

function cfgIn(dir, extra = {}) {
	return resolveConfig({ bulk: ["^node --test"], statePath: join(dir, "p.json"), verdictPath: join(dir, "v"), intervalSec: 10, actSec: 10, ...extra }, { home: dir });
}

test("hot report names the runs and programs holding the CPU", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const procs = ps([
		[10, 1, "80.0", "node --test a"],
		[11, 10, "70.0", "node /x/a.test.mjs"],
		[20, 1, "30.0", "/Applications/Chrome"],
	]);
	const r = hotReport(procs, cfgIn(dir));
	assert.equal(r.bulkRuns[0].run, "node --test a");
	assert.equal(r.bulkRuns[0].cpu, 150);
	assert.equal(r.topPrograms[0].program, "node");
});

test("the Mac turning hot writes a verdict and a hot report; start resumes old pauses", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const cfg = cfgIn(dir);
	writeRecord(cfg.statePath, { runs: [{ id: "x", label: "node", pausedAt: T, procs: [{ pid: 10, startKey: T }] }] });
	const lines = [];
	const signals = [];
	const sys = { signal: (pid, sig) => signals.push([pid, sig]) || true, lower() {}, quitApp: () => true, run: () => true };
	let cpu = 95;
	const d = createDaemon(cfg, {
		log: (l) => lines.push(l),
		readProcesses: () => ps([[10, 1, "90.0", "node --test a"]]),
		readCpu: () => cpu,
		readPressure: () => ({ level: 1, ok: true }),
		sys,
	});
	// What start() does first, without its timer and signal handlers:
	d.actors.resume({ all: true, why: "start" });
	assert.deepEqual(signals, [[10, "SIGCONT"]]);
	for (let i = 0; i < 3; i++) d.check();
	assert.ok(lines.some((l) => l.action === "verdict" && l.verdict === "hot"));
	assert.ok(lines.some((l) => l.action === "hot-report" && l.bulkRuns.length === 1));
	cpu = 20;
	for (let i = 0; i < 3; i++) d.check();
	assert.ok(lines.some((l) => l.action === "verdict" && l.verdict === "cool"));
});

test("process lines with memory parse, and the hot report lists memory holders", () => {
	const procs = parsePs(`10 1 S 5.0 2048000 ${T} /Applications/Big.app/Contents/MacOS/Big\n11 1 S 1.0 1024 ${T} node --test a`);
	assert.equal(procs[0].rssKb, 2048000);
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const r = hotReport(procs, cfgIn(dir));
	assert.equal(r.topMemory[0].program, "Big");
	assert.equal(r.topMemory[0].memMb, 2000);
});

test("each check enforces the per-kind cap, even while cool", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const cfg = cfgIn(dir, { kindCaps: { "^node --test": 1 } });
	const signals = [];
	const sys = { signal: (pid, sig) => signals.push([pid, sig]) || true, lower() {}, quitApp: () => true, run: () => true };
	const procs = parsePs(`10 1 S 5.0 Wed Nov 25 21:00:00 2026 node --test a\n20 1 S 5.0 Wed Nov 25 21:05:00 2026 node --test b`);
	const d = createDaemon(cfg, { log: () => {}, readProcesses: () => procs, readCpu: () => 20, readPressure: () => ({ level: 1, ok: true }), sys });
	d.check();
	assert.deepEqual(signals, [[20, "SIGSTOP"]], "the newer run waits");
});

test("swap crossing 80% is logged once each way", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const lines = [];
	let swap = 50;
	const d = createDaemon(cfgIn(dir), {
		log: (l) => lines.push(l),
		readProcesses: () => [],
		readCpu: () => 10,
		readPressure: () => ({ level: 1, ok: true }),
		readSwap: () => swap,
		sys: { signal: () => true, lower() {}, quitApp: () => true, run: () => true },
	});
	d.check();
	swap = 85;
	d.check();
	d.check();
	swap = 60;
	d.check();
	const s = lines.filter((l) => l.action === "swap").map((l) => l.result);
	assert.deepEqual(s, ["swap above 80%", "swap back under 80%"]);
});

test("the log file gets one JSON line per event and rotates past its size, keeping one old file", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const cfg = cfgIn(dir, { logMaxBytes: 1024 });
	assert.equal(cfg.logPath, join(dir, ".virama", "log.jsonl"));
	const out = [];
	const log = makeLogger(cfg, { isTTY: false, write: (s) => out.push(s) });
	for (let i = 0; i < 40; i++) log({ action: "pause-bulk", run: "node", n: i });
	assert.deepEqual(out, [], "a launchd job's stdout stays quiet when the log has a file");
	const cur = readFileSync(cfg.logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const old = readFileSync(`${cfg.logPath}.1`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.ok(statSync(`${cfg.logPath}.1`).size >= 1024 && statSync(cfg.logPath).size < 1024 + 100);
	assert.equal(old[0].action, "pause-bulk");
	assert.equal(cur.at(-1).n, 39);
	assert.equal(old.length + cur.length < 40, true, "only one old file is kept");
});

test("a failed log write goes to standard output and does not stop Virama", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const logPath = join(dir, "log.jsonl");
	mkdirSync(logPath); // every append fails, as on a full disk
	const out = [];
	makeLogger(cfgIn(dir, { logPath }), { isTTY: false, write: (s) => out.push(s) })({ action: "stop" });
	assert.equal(JSON.parse(out.join("")).action, "stop");
	const tty = [];
	makeLogger(cfgIn(dir, { logPath }), { isTTY: true, write: (s) => tty.push(s) })({ action: "stop" });
	assert.equal(tty.length, 1, "a terminal sees the line once");

	// Standard output can fail too (launchd's file is on the same disk): a read-only one stands in.
	const readOnly = join(dir, "stdout");
	writeFileSync(readOnly, "");
	const fd = openSync(readOnly, "r");
	const script = `import { makeLogger } from ${JSON.stringify(new URL("../src/daemon.mjs", import.meta.url).href)};
const log = makeLogger({ logPath: ${JSON.stringify(logPath)} });
log({ action: "one" });
setImmediate(() => { log({ action: "two" }); process.stderr.write("alive"); });`;
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", fd, "pipe"], encoding: "utf8" });
	closeSync(fd);
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.stderr, "alive");
});

test("a reading a minute names the 10 s CPU average, memory pressure, verdict and marks", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const cfg = cfgIn(dir, { intervalSec: 1, actSec: 1 });
	const lines = [];
	let t = 0;
	let cpu = 0;
	const d = createDaemon(cfg, { log: (l) => lines.push(l), readProcesses: () => [], readCpu: () => cpu, readPressure: () => ({ level: 2, ok: true }), readSwap: () => 40, now: () => t, mono: () => t, sys: { run: () => true } });
	for (let i = 0; i < 70; i++) {
		cpu = i < 60 ? 10 : 60; // the minute line at check 60 averages nine 10s and one 60
		d.check();
		t += 1000;
	}
	const readings = lines.filter((l) => l.action === "reading");
	assert.equal(readings.length, 2, "the first check, then one a minute later");
	assert.deepEqual(readings[1], { action: "reading", cpu10s: 15, pressure: 2, verdict: "hot", cause: "memory", highMark: 90, lowMark: 70, holdSec: 30, step: readings[1].step, swapPct: 40 });
});

const TOP = (fseMb) => `PhysMem: 14G used\n\nPID    COMMAND          MEM\n14256  fseventsd        ${fseMb}M\n10     Big              ${9000}M\n`;
const quietDeps = { readSwap: () => 40, readTop: async () => null, openFiles: async () => new Map() };

test("the lever runs at once, then every endLeftoverTestsEverySec, only while memory is the cause", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const calls = [];
	let stillHot;
	const actors = { paused: () => [], step() {}, resume() {}, capCheck() {}, memoryLevers: (cause, still) => (calls.push([t / 1000, cause]), (stillHot = still), Promise.resolve()) };
	let t = 0;
	let reading = { cpu: 95, level: 2 }; // hot on CPU and memory at once: the cause is CPU
	const d = createDaemon(cfgIn(dir), { ...quietDeps, log: () => {}, actors, readProcesses: () => [], readCpu: () => reading.cpu, readPressure: () => ({ level: reading.level, ok: true }), now: () => t, mono: () => t });
	const run = (sec) => {
		for (let i = 0; i < sec / 10; i++) {
			d.check();
			t += 10_000;
		}
	};
	run(600);
	assert.deepEqual(calls, [], "never while the cause is CPU");
	reading = { cpu: 20, level: 2 }; // the same hot spell: the cause turns to memory
	run(610);
	assert.deepEqual(calls, [[600, "memory"], [900, "memory"], [1200, "memory"]], "at once, then every 300 s");
	assert.equal(stillHot(), true);
	reading = { cpu: 95, level: 2 };
	run(10);
	assert.equal(stillHot(), false, "a pass at work sees the cause change");
	reading = { cpu: 20, level: 2 };
	run(10);
	assert.equal(calls.length, 4, "memory the cause again: at once");
	reading = { cpu: 20, level: 1 };
	run(600);
	assert.equal(stillHot(), false);
	assert.equal(calls.length, 4, "never while cool");
	const every = createDaemon(cfgIn(dir, { endLeftoverTestsEverySec: 60 }), { ...quietDeps, log: () => {}, actors, readProcesses: () => [], readCpu: () => 20, readPressure: () => ({ level: 2, ok: true }), now: () => t, mono: () => t });
	calls.length = 0;
	for (let i = 0; i < 18; i++) {
		every.check();
		t += 10_000;
	}
	assert.equal(calls.length, 3, "the setting sets the pace");
});

test("the orphan sweep runs once per actSec whatever the verdict, and only with endOrphans on", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	let sweeps = 0;
	const actors = { paused: () => [], step() {}, resume() {}, capCheck() {}, memoryLevers: () => Promise.resolve(), orphanSweep: () => sweeps++ };
	let t = 0;
	const deps = { ...quietDeps, log: () => {}, actors, readProcesses: () => [], readCpu: () => 20, readPressure: () => ({ level: 1, ok: true }), now: () => t, mono: () => t };
	const on = createDaemon(cfgIn(dir, { endOrphans: true, intervalSec: 1, actSec: 10 }), deps);
	for (let i = 0; i < 30; i++, t += 1000) on.check();
	assert.equal(sweeps, 3, "cool, every 10 s");
	sweeps = 0;
	const off = createDaemon(cfgIn(dir, { intervalSec: 1, actSec: 10 }), deps);
	for (let i = 0; i < 30; i++, t += 1000) off.check();
	assert.equal(sweeps, 0);
});

test("every orphan sweep is counted on the minute reading, and the daily sweep line reads the counts back", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const actors = { paused: () => [], step() {}, resume() {}, capCheck() {}, memoryLevers: () => Promise.resolve(), orphanSweep() {} };
	const start = Date.parse("2026-12-20T12:00:00Z");
	let t = start;
	const lines = [];
	const log = (l) => lines.push({ at: new Date(t).toISOString(), ...l });
	const d = createDaemon(cfgIn(dir, { endOrphans: true, intervalSec: 1, actSec: 10 }), { ...quietDeps, log, readLog: () => lines, actors, readProcesses: () => [], readCpu: () => 20, readPressure: () => ({ level: 1, ok: true }), now: () => t, mono: () => t });
	for (let i = 0; i < 121; i++, t += 1000) d.check();
	const readings = lines.filter((l) => l.action === "reading");
	assert.deepEqual(readings.map((l) => l.orphanSweeps), [undefined, 6, 6], "the first reading comes before the first sweep");
	assert.deepEqual(lines.filter((l) => l.action === "sweep-day").map((l) => l.sweeps.orphans), [0], "one daily line, at the first minute");
	t = start + 86_400_000;
	d.check();
	const day = lines.filter((l) => l.action === "sweep-day").at(-1);
	const counted = lines.filter((l) => l.action === "reading").reduce((n, l) => n + (l.orphanSweeps ?? 0), 0);
	assert.deepEqual([day.sweeps.orphans, counted, day.hotMin], [13, 13, 0], "a day later, the line counts every sweep of the day: 121 s at one per 10 s");
});

test("one actSec check reads the process table once for the cap and the orphan sweep, and asks launchctl only for a lost run", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	let reads = 0;
	let launchctl = 0;
	const procs = ps([[10, 5, "5.0", "node --test a"], [5, 1, "1.0", "/Applications/Claude.app/Contents/MacOS/claude"]]);
	const sys = { signal: () => true, lower() {}, quitApp: () => true, run: () => true, launchdPids: () => (launchctl++, new Set()) };
	const d = createDaemon(cfgIn(dir, { endOrphans: true, kindCaps: { "^node --test": 2 } }), { ...quietDeps, log: () => {}, readProcesses: () => (reads++, procs), readCpu: () => 20, readPressure: () => ({ level: 1, ok: true }), sys });
	d.check();
	assert.equal(reads, 1, "one ps for both");
	assert.equal(launchctl, 0, "no run lost its parent");
});

test("a memory-hot report names the programs that use the most memory", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const lines = [];
	const procs = parsePs(`10 1 S 1.0 ${3000 * 1024} ${T} /Applications/Big.app/Contents/MacOS/Big\n11 1 S 1.0 ${200 * 1024} ${T} node small.mjs`);
	const d = createDaemon(cfgIn(dir), { ...quietDeps, log: (l) => lines.push(l), readProcesses: () => procs, readCpu: () => 20, readPressure: () => ({ level: 4, ok: true }), sys: { signal: () => true, run: () => true } });
	for (let i = 0; i < 3; i++) d.check();
	assert.equal(lines.find((l) => l.action === "verdict" && l.verdict === "hot").cause, "memory");
	const report = lines.find((l) => l.action === "hot-report");
	assert.deepEqual(report.topMemory.map((m) => [m.program, m.memMb]), [["Big", 3000], ["node small.mjs", 200]]);
});

test("a hot report has fseventsdMb", async () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	assert.equal(hotReport([], cfgIn(dir)).fseventsdMb, null, "null before the first memory reading");
	const lines = [];
	let cpu = 20;
	let top = TOP(3500);
	const d = createDaemon(cfgIn(dir), { ...quietDeps, readTop: async () => top, log: (l) => lines.push(l), readProcesses: () => [], readCpu: () => cpu, readPressure: () => ({ level: 1, ok: true }), sys: { signal: () => true, run: () => true } });
	d.check(); // the first check takes the minute's reading, beside the check
	await d.refresh();
	top = null; // a failed reading keeps the last value
	await d.refresh();
	cpu = 95;
	for (let i = 0; i < 3; i++) d.check();
	assert.equal(lines.find((l) => l.action === "hot-report").fseventsdMb, 3500);
});

test("the minute's reading logs the tool servers over the mark once per change, and the hot report carries them", async () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const lines = [];
	let copies = 6;
	const OLD = "Wed Nov 25 20:00:00 2026";
	const procs = () => parsePs([`100 1 S 1.0 1024 ${OLD} /opt/claude`, ...Array.from({ length: copies }, (_, i) => `${200 + i} 100 S 1.0 1024 ${OLD} node /srv/quiet.mjs`)].join("\n"));
	const top = `PID COMMAND MEM\n${Array.from({ length: 8 }, (_, i) => `${200 + i} node 100M`).join("\n")}\n`;
	const d = createDaemon(cfgIn(dir), { ...quietDeps, readTop: async () => top, log: (l) => lines.push(l), readProcesses: procs, readCpu: () => 95, readPressure: () => ({ level: 1, ok: true }), now: () => Date.parse("Wed Nov 25 21:00:00 2026"), sys: { signal: () => true, run: () => true } });
	await d.refresh();
	await d.refresh();
	copies = 5;
	await d.refresh();
	const logged = lines.filter((l) => l.action === "tool-servers");
	assert.deepEqual(logged, [
		{ action: "tool-servers", warnAt: 6, groups: [{ program: "node quiet.mjs", copies: 6, memMb: 600, neverConnected: 0 }] },
		{ action: "tool-servers", warnAt: 6, groups: [] },
	]);
	copies = 7;
	await d.refresh();
	for (let i = 0; i < 3; i++) d.check();
	assert.deepEqual(lines.find((l) => l.action === "hot-report").toolServers, [{ program: "node quiet.mjs", copies: 7, memMb: 700, neverConnected: 0 }]);
	const broken = createDaemon(cfgIn(dir), { ...quietDeps, log: (l) => lines.push(l), readProcesses: () => { throw new Error("no ps"); } });
	await broken.refresh();
	assert.equal(lines.at(-1).result, "memory reading: no ps");
});

test("a hangup stops Virama like SIGTERM: every paused run is resumed first", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const cfg = cfgIn(dir);
	const lines = [];
	const signals = [];
	const sys = { signal: (pid, sig) => signals.push([pid, sig]) || true, lower() {}, quitApp: () => true, run: () => true };
	let exited = null;
	const d = createDaemon(cfg, { log: (l) => lines.push(l), readProcesses: () => ps([[10, 1, "1.0", "node --test a"]]), sys, takeLock: () => () => {}, exit: (c) => (exited = c) });
	const before = Object.fromEntries(["SIGTERM", "SIGINT", "SIGHUP", "exit"].map((s) => [s, process.listeners(s)]));
	const api = d.start();
	writeRecord(cfg.statePath, { runs: [{ id: "x", label: "node", pausedAt: T, procs: [{ pid: 10, startKey: T }] }] });
	try {
		process.emit("SIGHUP", "SIGHUP");
		assert.deepEqual(signals, [[10, "SIGCONT"]]);
		assert.ok(lines.some((l) => l.action === "stop" && l.signal === "SIGHUP"));
		assert.equal(exited, 0);
	} finally {
		if (exited === null) api.stop();
		for (const [s, keep] of Object.entries(before)) for (const f of process.listeners(s)) if (!keep.includes(f)) process.off(s, f);
	}
});

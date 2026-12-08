import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Actors } from "../src/actors.mjs";
import { resolveConfig } from "../src/config.mjs";
import { createDaemon } from "../src/daemon.mjs";
import { diskFreePct } from "../src/sensor.mjs";
import { cleanupDue, exitCodeOf, ownTrashPandaScript, readTrashPandaLive, startsTrashPanda, trashPandaCommand } from "../src/trash-panda.mjs";

const NOW = Date.parse("2026-12-01T09:00:00.000Z");

function setup(extra = {}, tpLive = {}) {
	const dir = mkdtempSync(join(tmpdir(), "virama-tp-"));
	const cfg = resolveConfig({ statePath: join(dir, "p.json"), verdictPath: join(dir, "v"), intervalSec: 10, actSec: 10, runTrashPanda: true, ...extra }, { home: dir });
	mkdirSync(cfg.trashPandaDir, { recursive: true });
	if (tpLive) writeTp(cfg, tpLive);
	return { dir, cfg };
}

// trash-panda's live file, in the shape its reference documents.
function writeTp(cfg, over = {}) {
	const live = {
		format: 1,
		at: new Date(NOW).toISOString(),
		preview: true,
		state: "idle",
		marks: { lowPct: 20, criticalPct: 10 },
		triggers: { lowDisk: true, schedule: true, sessionStart: true },
		everySec: 3600,
		run: null,
		last: null,
		nextRunAt: new Date(NOW + 3600_000).toISOString(),
		lowDiskWaitPct: null,
		command: null,
		...over,
	};
	writeFileSync(join(cfg.trashPandaDir, "live.json"), JSON.stringify(live));
}

// A daemon with fake readings and a fake runner that records each command and answers with `code`.
function daemon(cfg, { cpu = 20, pressure = 1, disk = { freePct: 50, freeBytes: 250 * 2 ** 30 }, code = 0, script = "/stand-in/trash-panda.mjs" } = {}) {
	const runs = [];
	const lines = [];
	const r = { cpu, pressure, disk, code, t: NOW };
	const sys = {
		signal: () => true,
		lower() {},
		quitApp: () => true,
		run: (argv, { onExit = () => {} } = {}) => {
			// The same runner serves the fseventsd reading: only trash-panda starts are counted here.
			if (!argv.includes("--by")) return false;
			runs.push(argv);
			(typeof r.code === "function" ? r.code() : Promise.resolve(r.code)).then(onExit);
			return true;
		},
	};
	const actors = new Actors({ cfg, sys, readProcesses: () => [], log: (l) => lines.push(l), trashPandaScript: script });
	const d = createDaemon(cfg, {
		log: (l) => lines.push(l),
		actors,
		sys,
		readProcesses: () => [],
		readCpu: () => r.cpu,
		readPressure: () => ({ level: r.pressure, ok: true }),
		readSwap: () => null,
		readMemory: () => null,
		readDisk: () => r.disk,
		now: () => r.t,
		mono: () => r.t,
		exit: () => {},
	});
	const checks = async (n = 1, stepMs = 10_000) => {
		for (let i = 0; i < n; i++) {
			const out = d.check();
			await out.cleanup;
			r.t += stepMs;
		}
	};
	return { d, r, runs, lines, checks, tp: () => lines.filter((l) => l.action === "trash-panda") };
}

test("low disk and the schedule each start trash-panda, and its switches stop them", async () => {
	const { cfg } = setup();
	const low = daemon(cfg, { disk: { freePct: 15, freeBytes: 75 * 2 ** 30 } });
	await low.checks(1);
	assert.deepEqual(low.tp().map((l) => [l.reason, l.result]), [["low-disk", "started"]]);
	assert.deepEqual(low.runs[0].slice(-3), ["run", "--by", "virama"]);

	writeTp(cfg, { triggers: { lowDisk: false, schedule: true }, nextRunAt: new Date(NOW - 1000).toISOString() });
	const sched = daemon(cfg, { disk: { freePct: 15, freeBytes: 1 } });
	await sched.checks(1);
	assert.deepEqual(sched.tp().map((l) => l.reason), ["schedule"], "the low-disk switch off: the due schedule starts instead");

	writeTp(cfg, { triggers: { lowDisk: false, schedule: false }, nextRunAt: new Date(NOW - 1000).toISOString() });
	const off = daemon(cfg, { disk: { freePct: 15, freeBytes: 1 } });
	await off.checks(3);
	assert.equal(off.runs.length, 0, "both switches off: nothing starts");

	writeTp(cfg, { nextRunAt: new Date(NOW + 60_000).toISOString() });
	const notDue = daemon(cfg);
	await notDue.checks(1);
	assert.equal(notDue.runs.length, 0, "a schedule not yet due starts nothing");
});

test("disk that stays low waits for one more point", () => {
	const live = { at: new Date(NOW).toISOString(), state: "idle", marks: { lowPct: 20, criticalPct: 10 }, triggers: { lowDisk: true }, lowDiskWaitPct: 14 };
	assert.equal(cleanupDue({ freePct: 14.5, live, nowMs: NOW }), null);
	assert.deepEqual(cleanupDue({ freePct: 13.9, live, nowMs: NOW }), { reason: "low-disk" });
	assert.equal(cleanupDue({ freePct: 15, live: { ...live, state: "running" }, nowMs: NOW }), null, "no start while its cleanup runs");
});

test("hot memory starts worktrees only, also while CPU is the named cause", async () => {
	const { cfg } = setup();
	const m = daemon(cfg, { cpu: 99, pressure: 2 });
	await m.checks(2);
	assert.equal(m.runs.length, 0, "memory must hold for the hold time first");
	await m.checks(1);
	assert.equal(m.lines.find((l) => l.action === "verdict" && l.verdict === "hot").cause, "cpu");
	assert.deepEqual(m.tp().map((l) => [l.reason, l.only]), [["memory-hot", "worktrees"]]);
	assert.deepEqual(m.runs[0].slice(-5), ["run", "--by", "virama", "--only", "worktrees"]);
	await m.checks(20); // 200 s more of hot memory
	assert.equal(m.runs.length, 1, "at most one start every 5 minutes");
	await m.checks(10);
	assert.equal(m.runs.length, 2);

	const { cfg: c2 } = setup({ trashPandaWhenMemoryHot: false });
	const offM = daemon(c2, { pressure: 2 });
	await offM.checks(5);
	assert.equal(offM.runs.length, 0, "its switch off: hot memory starts nothing");
});

test("hot CPU alone starts nothing", async () => {
	const { cfg } = setup();
	const c = daemon(cfg, { cpu: 99, pressure: 1 });
	await c.checks(40);
	assert.ok(c.lines.some((l) => l.action === "verdict" && l.verdict === "hot"));
	assert.equal(c.runs.length, 0);
});

test("off means no start, no signal and no package needed", async () => {
	const { cfg } = setup({ runTrashPanda: false }, { nextRunAt: new Date(NOW - 1000).toISOString() });
	const o = daemon(cfg, { cpu: 99, pressure: 2, disk: { freePct: 5, freeBytes: 1 } });
	const h = o.d.start();
	await o.checks(40);
	h.stop();
	assert.equal(o.runs.length, 0);
	assert.equal(o.tp().length, 0);
	assert.equal(existsSync(join(cfg.trashPandaDir, "in-charge.json")), false);
	assert.equal(JSON.parse(readFileSync(cfg.livePath, "utf8")).disk, undefined, "the screen gets no disk row");
	const own = ownTrashPandaScript();
	assert.ok(own === null || /node_modules[\\/]@oficiallyakshay[\\/]trash-panda[\\/]/.test(own), "the package is a dependency now: its copy is found only inside node_modules, and nothing started it");
});

test("the set-up copy runs, and Virama's own copy runs only when none is set up or its file is missing", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-copy-"));
	const node = join(dir, "bin", "node");
	const saved = join(dir, "global", "trash-panda", "scripts", "claude-leftovers-cleanup.mjs");
	const own = join(dir, "node_modules", "@oficiallyakshay", "trash-panda", "scripts", "claude-leftovers-cleanup.mjs");
	for (const f of [node, saved, own]) {
		mkdirSync(join(f, ".."), { recursive: true });
		writeFileSync(f, "");
	}
	const opts = { ownScript: own, node: "/full/path/node" };
	assert.deepEqual(trashPandaCommand({ command: [node, saved] }, opts), [node, saved], "the copy setup saved");
	assert.deepEqual(trashPandaCommand({ command: null }, opts), ["/full/path/node", own], "not set up: Virama's own copy");
	assert.deepEqual(trashPandaCommand(null, opts), ["/full/path/node", own], "no live file: Virama's own copy");
	assert.deepEqual(trashPandaCommand({ command: [node, join(dir, "gone.mjs")] }, opts), ["/full/path/node", own], "its file is missing: Virama's own copy");
	assert.equal(trashPandaCommand({ command: null }, { ownScript: null }), null, "no copy at all");
	assert.equal(readTrashPandaLive(dir), null, "no live file reads as none");
});

test("a start uses sys.run and reads the exit code", async () => {
	const { cfg } = setup({}, { nextRunAt: new Date(NOW - 1000).toISOString() });
	const ok = daemon(cfg, { code: 0 });
	await ok.checks(1);
	assert.deepEqual(ok.runs[0], [process.execPath, "/stand-in/trash-panda.mjs", "run", "--by", "virama"]);
	assert.equal(ok.tp()[0].result, "started");

	const bad = daemon(cfg, { code: 1 });
	await bad.checks(1);
	assert.deepEqual([bad.tp()[0].result, bad.tp()[0].exitCode], ["failed", 1]);
	await bad.checks(6); // 60 s later the schedule is still due: tried again
	assert.equal(bad.runs.length, 2, "a failure is tried again at the next trigger, 60 s on");

	const none = daemon(cfg, { script: null });
	await none.checks(1);
	assert.equal(none.runs.length, 0);
	assert.equal(none.tp()[0].result, "failed", "no copy to start is a logged failure");
});

test("a held lock never gives two cleanups", async () => {
	const { cfg } = setup({}, { nextRunAt: new Date(NOW - 1000).toISOString() });
	const held = daemon(cfg, { code: 3 });
	await held.checks(1);
	assert.equal(held.tp()[0].result, "already-running");
	await held.checks(5); // 50 s
	assert.equal(held.runs.length, 1, "no new start within 60 s of a refused one");
	await held.checks(1);
	assert.equal(held.runs.length, 2);

	let finish;
	const slow = daemon(cfg, { code: () => new Promise((res) => (finish = res)) });
	slow.d.check();
	slow.r.t += 120_000;
	slow.d.check();
	assert.equal(slow.runs.length, 1, "one start at a time");
	finish(0);
});

test("the signal is fresh while running and goes old after a stop", async () => {
	const { cfg } = setup();
	const s = daemon(cfg);
	const h = s.d.start();
	await s.checks(1);
	const file = join(cfg.trashPandaDir, "in-charge.json");
	const first = JSON.parse(readFileSync(file, "utf8"));
	assert.deepEqual({ ...first, at: Date.parse(first.at) }, { format: 1, tool: "virama", pid: process.pid, at: NOW, ttlSec: 60 });
	await s.checks(1);
	assert.equal(Date.parse(JSON.parse(readFileSync(file, "utf8")).at), NOW + 10_000, "each check writes it again");
	h.stop();
	s.r.t += 120_000;
	await s.checks(1);
	const after = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(Date.parse(after.at), NOW + 10_000, "no write after a stop");
	assert.ok(s.r.t - Date.parse(after.at) > after.ttlSec * 1000, "so it goes old");
});

test("a dry run never writes it", async () => {
	const { cfg } = setup({ dryRun: true }, { nextRunAt: new Date(NOW - 1000).toISOString() });
	const s = daemon(cfg);
	const h = s.d.start();
	await s.checks(3);
	h.stop();
	assert.equal(existsSync(join(cfg.trashPandaDir, "in-charge.json")), false);
	assert.equal(s.runs.length, 0, "a dry run starts nothing");
	assert.equal(s.tp()[0].result, "dry-run");

	const { cfg: off } = setup();
	const notStarted = daemon(off);
	await notStarted.checks(2); // check() without start(): no instance lock, so not the live daemon
	assert.equal(existsSync(join(off.trashPandaDir, "in-charge.json")), false);
});

test("a disk reading that fails is not low", async () => {
	assert.equal(diskFreePct("/x", () => { throw new Error("EIO"); }), null);
	assert.deepEqual(diskFreePct("/x", () => ({ blocks: 1000, bavail: 150, bsize: 4096 })), { freePct: 15, freeBytes: 150 * 4096 });
	assert.equal(diskFreePct("/x", () => ({ blocks: 0, bavail: 0, bsize: 4096 })), null);
	const { cfg } = setup();
	const f = daemon(cfg, { disk: null });
	await f.checks(3);
	assert.equal(f.runs.length, 0);
	assert.equal(JSON.parse(readFileSync(cfg.livePath, "utf8")).disk, undefined);

	const g = daemon(cfg, { disk: { freePct: 15.04, freeBytes: 75 * 2 ** 30 } });
	await g.checks(1);
	assert.deepEqual(JSON.parse(readFileSync(cfg.livePath, "utf8")).disk, { freePct: 15, freeBytes: 75 * 2 ** 30, lowPct: 20, criticalPct: 10 });
});

test("a deadWorkCommand that starts trash-panda is skipped with a warning", () => {
	for (const argv of [["trash-panda", "run"], ["/opt/bin/trash-panda"], ["node", "/x/scripts/claude-leftovers-cleanup.mjs", "run"], ["sh", "-c", "trash-panda run"]]) assert.ok(startsTrashPanda(argv), argv.join(" "));
	assert.equal(startsTrashPanda(["zclean", "--yes"]), false);
	const { cfg } = setup({ deadWorkCommand: ["trash-panda", "run"] });
	const runs = [];
	const lines = [];
	const a = new Actors({ cfg, sys: { run: (argv) => runs.push(argv) }, readProcesses: () => [], log: (l) => lines.push(l) });
	a.step(1, "cpu");
	assert.equal(runs.length, 0);
	assert.match(lines[0].result, /^skipped/);
	assert.equal(lines[0].warning, true);
	const { cfg: offCfg } = setup({ runTrashPanda: false, deadWorkCommand: ["trash-panda", "run"] });
	new Actors({ cfg: offCfg, sys: { run: (argv) => runs.push(argv) }, readProcesses: () => [], log: () => {} }).step(1, "cpu");
	assert.equal(runs.length, 1, "with runTrashPanda off the command runs as before");
});

test("the real runner reads the exit code", async () => {
	const { realSys } = await import("../src/actors.mjs");
	// The runner unrefs its child and its timer, so the daemon's own interval keeps Node running; here this one does.
	const alive = setInterval(() => {}, 1000);
	try {
		assert.equal(await exitCodeOf(realSys, [process.execPath, "-e", "process.exit(3)"]), 3);
		assert.equal(await exitCodeOf(realSys, [process.execPath, "-e", ""]), 0);
		assert.equal(await exitCodeOf(realSys, ["/no/such/program"]), "error");
		assert.equal(await exitCodeOf(realSys, [""]), null, "a command spawn refuses at once");
		const slow = { run: (argv, o) => realSys.run(argv, { ...o, timeoutMs: 50 }) };
		assert.equal(await exitCodeOf(slow, [process.execPath, "-e", "setTimeout(() => {}, 5000)"]), "timeout", "the time limit ends the starter");
	} finally {
		clearInterval(alive);
	}
});

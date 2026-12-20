import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Actors, label, realSys } from "../src/actors.mjs";
import { resolveConfig } from "../src/config.mjs";
import { findRuns, parsePs } from "../src/proc.mjs";
import { readRecord } from "../src/record.mjs";

const T1 = "Wed Nov 25 21:00:00 2026";
const T2 = "Wed Nov 25 21:05:00 2026";
const T3 = "Wed Nov 25 21:10:00 2026";

function table(rows) {
	return parsePs(rows.map(([pid, ppid, stat, start, cmd]) => `${pid} ${ppid} ${stat} 12.5 ${start} ${cmd}`).join("\n"));
}

// A Claude session (never touched), two test runs under it, one git run, and a run that calls a model.
function world() {
	return [
		[100, 1, "S", T1, "/Applications/Claude.app/Contents/MacOS/claude --output-format stream-json"],
		[200, 100, "S", T1, "/bin/zsh -c node --test test/"],
		[201, 200, "S", T1, "node --test test/"],
		[202, 201, "S", T1, "node /repo/test/a.test.mjs"],
		[300, 100, "S", T3, "/bin/zsh -c claude plugin test ."],
		[301, 300, "S", T3, "claude plugin test ."],
		[302, 301, "S", T3, "claude plugin test --file a"],
		[303, 301, "S", T3, "claude plugin test --file b"],
		[400, 100, "S", T2, "node --test --coverage"],
		[401, 400, "S", T2, "/usr/bin/git -C /repo status"],
		[500, 100, "S", T2, "node --test smoke"],
		[501, 500, "S", T2, "claude -p summarise"],
		[600, 100, "S+", T3, "node --test watched"],
	];
}

function setup(rows = world(), extra = {}) {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const cfg = resolveConfig(
		{
			bulk: ["^node --test", "^claude plugin test \\.$"],
			neverTouch: ["claude -p", "stream-json"],
			statePath: join(dir, "paused.json"),
			verdictPath: join(dir, "verdict"),
			...extra,
		},
		{ home: dir },
	);
	const state = { rows: rows.map((r) => [...r]) };
	const signals = [];
	const lowered = [];
	const lines = [];
	const sys = {
		signal(pid, sig) {
			signals.push([pid, sig]);
			const r = state.rows.find((x) => x[0] === pid);
			if (!r) return false;
			if (sig === "SIGSTOP") r[2] = "T";
			if (sig === "SIGCONT" && !state.stickStopped?.has(pid)) r[2] = "S";
			return true;
		},
		lower: (pids) => lowered.push(...pids),
		quitApp: () => true,
		run: () => true,
	};
	const a = new Actors({ cfg, sys, readProcesses: () => table(state.rows), log: (l) => lines.push(l), now: () => Date.parse(T3) });
	return { a, cfg, state, signals, lowered, lines };
}

test("runs are found at their top bulk command, with their whole tree", () => {
	const { cfg, state } = setup();
	const runs = findRuns(table(state.rows), cfg, -1);
	const byRoot = Object.fromEntries(runs.map((r) => [r.rootPid, r]));
	assert.deepEqual(Object.keys(byRoot).map(Number).sort(), [201, 301, 400, 500, 600]);
	assert.deepEqual(byRoot[301].pids.sort(), [301, 302, 303]);
	assert.equal(byRoot[400].pausable, false, "a run holding git is lowered only");
	assert.equal(byRoot[500].neverTouch, true, "a run that calls a model is never touched");
	assert.equal(byRoot[600].pausable, false, "a run in a terminal's foreground is lowered only");
	assert.equal(byRoot[201].pausable, true);
});

test("pause takes the newest pausable run, whole tree, and records it first", () => {
	const { a, signals, cfg } = setup();
	a.step(4, "cpu");
	const stopped = signals.filter(([, s]) => s === "SIGSTOP").map(([p]) => p).sort();
	assert.deepEqual(stopped, [301, 302, 303], "the plugin test run started last");
	const rec = readRecord(cfg.statePath);
	assert.equal(rec.runs.length, 1);
	assert.equal(rec.runs[0].label, "claude plugin test");
	a.step(4, "cpu");
	const second = signals.filter(([, s]) => s === "SIGSTOP").map(([p]) => p);
	assert.ok(second.includes(201) && second.includes(202), "then the next newest");
	assert.ok(!second.includes(400) && !second.includes(500) && !second.includes(600) && !second.includes(100));
});

test("step 4 also lowers bulk work, never the session or a model run", () => {
	const { a, lowered } = setup();
	a.step(4, "cpu");
	assert.ok(lowered.includes(201) && lowered.includes(401) && lowered.includes(600));
	assert.ok(!lowered.includes(100) && !lowered.includes(500) && !lowered.includes(501));
});

test("resume frees the oldest paused run first, one per call", () => {
	const { a, signals, cfg } = setup();
	a.step(4, "cpu"); // plugin run
	a.step(4, "cpu"); // node --test run
	signals.length = 0;
	a.resume();
	const cont = signals.filter(([, s]) => s === "SIGCONT").map(([p]) => p).sort();
	assert.deepEqual(cont, [301, 302, 303], "paused first, resumed first");
	assert.equal(readRecord(cfg.statePath).runs.length, 1);
	a.resume();
	assert.equal(readRecord(cfg.statePath).runs.length, 0);
});

test("a restart resumes everything in the pause record", () => {
	const { a, state, signals, cfg } = setup();
	a.step(4, "cpu");
	a.step(4, "cpu");
	// A new Virama life reads the same record.
	const b = new Actors({ cfg, sys: a.sys, readProcesses: () => table(state.rows), log: () => {} });
	signals.length = 0;
	b.resume({ all: true, why: "start" });
	assert.equal(signals.filter(([, s]) => s === "SIGCONT").length, 5);
	assert.equal(readRecord(cfg.statePath).runs.length, 0);
	assert.ok(state.rows.every((r) => r[2] !== "T"));
});

test("resume never signals a reused pid", () => {
	const { a, state, signals } = setup();
	a.step(4, "cpu");
	// pid 302 exits and the number is reused by an unrelated process.
	const r = state.rows.find((x) => x[0] === 302);
	r[3] = "Thu Nov 26 01:00:00 2026";
	r[4] = "/usr/bin/unrelated";
	signals.length = 0;
	a.resume();
	assert.ok(!signals.some(([p, s]) => p === 302 && s === "SIGCONT"));
});

test("the safety check alerts when a process stays stopped", () => {
	const { a, state, lines } = setup();
	a.step(4, "cpu");
	state.stickStopped = new Set([302]);
	a.resume();
	const alert = lines.find((l) => l.action === "safety-check");
	assert.ok(alert?.alert, "an alert line is written");
});

test("dry run signals nothing", () => {
	const { a, signals, lowered } = setup(world(), { dryRun: true });
	a.step(3, "cpu");
	a.step(4, "cpu");
	assert.equal(signals.length, 0);
	assert.equal(lowered.length, 0);
});

test("labels never carry the full command line", () => {
	assert.equal(label("node /a/b/run.mjs --token abc123"), "node run.mjs");
	assert.equal(label("/usr/bin/curl -H 'Authorization: x' https://e"), "curl");
});

test("step 1 ends only orphaned bulk runs that are old enough and not launchd jobs", () => {
	const rows = [
		[700, 1, "S", T1, "node --test orphan"],
		[701, 700, "S", T1, "node /x/a.test.mjs"],
		[710, 1, "S", T1, "node --test launchd-job"],
		[720, 1, "S", T3, "node --test too-new"],
		[730, 100, "S", T1, "node --test has-parent"],
		[100, 1, "S", T1, "/Applications/Claude.app/Contents/MacOS/claude"],
	];
	const { a, signals, lines } = setup(rows, { endOrphans: true, orphanGraceSec: 120 });
	a.sys.launchdPids = () => new Set([710]);
	a.now = () => Date.parse(T3) + 60_000; // T1 runs are 11 minutes old, T3 is 1 minute old
	a.step(1, "cpu");
	const ended = signals.filter(([, s]) => s === "SIGTERM").map(([p]) => p).sort();
	assert.deepEqual(ended, [700, 701]);
	assert.ok(lines.some((l) => l.result === "ended orphan"));
});

// 2026-12-07: a push check exited and left its test pool running. launchd adopted the slot-lock script at the top,
// which matches no bulk pattern; each `node --test` run still had its live pool as parent, so none looked orphaned.
function strayPool(top = 800, leader = 790) {
	return {
		rows: [
			[top, 1, "S", T1, "/usr/bin/perl /repo/worker/slot-lock.pl tests -- node /repo/worker/test-pool.mjs --out x -- a.test.mjs"],
			[top + 1, top, "S", T1, "node /repo/worker/test-pool.mjs --out x -- a.test.mjs"],
			[top + 2, top + 1, "S", T1, "node --test a.test.mjs"],
			[top + 3, top + 2, "S", T1, "/usr/local/bin/node a.test.mjs"],
		],
		leader,
	};
}

test("a bulk run below an adopted parent whose process group leader is gone is an orphan: the whole adopted tree ends", () => {
	const pool = strayPool();
	const { a, signals, lines } = setup([...pool.rows, [100, 1, "S", T1, "/Applications/Claude.app/Contents/MacOS/claude"]], { endOrphans: true });
	a.sys.launchdPids = () => new Set([100]);
	a.sys.pgidOf = (pids) => new Map(pids.map((p) => [p, pool.leader]));
	a.now = () => Date.parse(T3);
	a.step(1, "cpu");
	assert.deepEqual(signals.filter(([, s]) => s === "SIGTERM").map(([p]) => p).sort(), [800, 801, 802, 803]);
	assert.ok(lines.some((l) => l.result === "ended orphan"));
});

test("an adopted parent that leads its own process group, is a launchd job, is too new or has an unknown group is kept", () => {
	const keep = (pgid, jobs, now = Date.parse(T3)) => {
		const pool = strayPool();
		const { a, signals } = setup(pool.rows, { endOrphans: true, orphanGraceSec: 120 });
		a.sys.launchdPids = () => new Set(jobs);
		a.sys.pgidOf = (pids) => new Map(pgid === undefined ? [] : pids.map((p) => [p, pgid]));
		a.now = () => now;
		a.step(1, "cpu");
		return signals.filter(([, s]) => s === "SIGTERM").length;
	};
	assert.equal(keep(800, []), 0, "leads its own group: a detached host such as tmux");
	assert.equal(keep(790, [800]), 0, "a launchd job");
	assert.equal(keep(undefined, []), 0, "group unreadable: fail safe");
	assert.equal(keep(790, [], Date.parse(T1) + 60_000), 0, "adopted parent younger than orphanGraceSec");
	assert.equal(keep(790, []), 4);
});

// A dev server put in the background by a shell that then exited keeps the shell's process group (790 here). The
// README says what happens to it; this pins the same, with the settings of the example that turns endOrphans on.
test("a detached server tree with a bulk child ends whole, unless it leads its own group or neverTouch lists it", () => {
	const example = JSON.parse(readFileSync(new URL("../examples/claude-code.json", import.meta.url), "utf8"));
	const server = [
		[900, 1, "S", T1, "npm run dev"],
		[901, 900, "S", T1, "node /repo/server.js"],
		[902, 900, "S", T1, "node /repo/node_modules/.bin/tsc --watch"],
		[903, 902, "S", T1, "/repo/node_modules/.bin/tsc --watch"],
	];
	const ended = (pgid, neverTouch = example.neverTouch) => {
		const { a, signals } = setup(server, { ...example, neverTouch });
		a.sys.launchdPids = () => new Set();
		a.sys.pgidOf = (pids) => new Map(pids.map((p) => [p, pgid]));
		a.orphanSweep();
		return signals.filter(([, s]) => s === "SIGTERM").map(([p]) => p).sort();
	};
	assert.deepEqual(ended(790), [900, 901, 902, 903], "the server ends with its bulk child");
	assert.deepEqual(ended(900), [], "leads its own group: kept");
	assert.deepEqual(ended(790, ["(^|/)npm run dev( |$)"]), [], "listed in neverTouch: kept");
});

// A session put in the background by a shell that then exited looks like any other lost tree. It is live work.
test("an orphaned tree that holds an agent session is kept, adopted above the run or the run itself", () => {
	const ended = (rows) => {
		const { a, signals } = setup(rows, { endOrphans: true });
		a.sys.launchdPids = () => new Set();
		a.sys.pgidOf = (pids) => new Map(pids.map((p) => [p, 790]));
		a.now = () => Date.parse(T3);
		a.orphanSweep();
		return signals.filter(([, s]) => s === "SIGTERM").length;
	};
	for (const agent of ["claude --resume abc", "/usr/local/bin/codex"]) {
		assert.equal(ended([[900, 1, "S", T1, "/bin/zsh -c run"], [901, 900, "S", T1, agent], [902, 901, "S", T1, "node --test a.test.mjs"]]), 0, `adopted above: ${agent}`);
		assert.equal(ended([[900, 1, "S", T1, "node --test a.test.mjs"], [901, 900, "S", T1, agent]]), 0, `below the run: ${agent}`);
	}
	assert.equal(ended([[900, 1, "S", T1, "/bin/zsh -c run"], [902, 900, "S", T1, "node --test a.test.mjs"]]), 2);
});

// Every lever that ends a process asks one judge: an app, the Outcome Factory engine or a session in the tree keeps it.
test("an orphaned tree that holds an app or the Outcome Factory engine is never ended", () => {
	const ended = (rows) => {
		const { a, signals } = setup(rows, { endOrphans: true });
		a.sys.launchdPids = () => new Set();
		a.sys.pgidOf = (pids) => new Map(pids.map((p) => [p, 790]));
		a.now = () => Date.parse(T3);
		a.orphanSweep();
		return signals.filter(([, s]) => s === "SIGTERM").length;
	};
	const ENGINE = "/usr/local/bin/node /Users/u/Library/Application Support/Outcome Factory/engine/1.0.0/src/job-process.mjs --db x";
	for (const holder of [ENGINE, "/Applications/Tool.app/Contents/MacOS/Tool --serve"]) {
		assert.equal(ended([[900, 1, "S", T1, holder], [902, 900, "S", T1, "node --test a.test.mjs"]]), 0, `adopted above: ${holder}`);
		assert.equal(ended([[900, 1, "S", T1, "node --test a.test.mjs"], [901, 900, "S", T1, holder]]), 0, `below the run: ${holder}`);
	}
});

test("the real process-group reader reads this process and leaves out a pid that does not exist", () => {
	const gone = spawnSync("true").pid; // a real pid that has exited
	const groups = realSys.pgidOf([process.pid, gone]);
	assert.ok(groups.get(process.pid) > 0);
	assert.equal(groups.has(gone), false);
	assert.equal(realSys.pgidOf([]).size, 0);
});

test("the orphan sweep runs on its own between incidents and logs only what it ends", () => {
	const pool = strayPool();
	const { a, signals, lines } = setup(pool.rows, { endOrphans: true });
	a.sys.launchdPids = () => new Set();
	a.sys.pgidOf = (pids) => new Map(pids.map((p) => [p, pool.leader]));
	a.now = () => Date.parse(T3);
	a.orphanSweep();
	assert.equal(signals.filter(([, s]) => s === "SIGTERM").length, 4);
	assert.equal(lines.at(-1).cause, "sweep");
	const quiet = setup([[100, 1, "S", T1, "/Applications/Claude.app/Contents/MacOS/claude"]], { endOrphans: true });
	quiet.a.sys.launchdPids = () => new Set([100]);
	quiet.a.orphanSweep();
	assert.equal(quiet.lines.length, 0);
	const off = setup(pool.rows);
	off.a.sys.launchdPids = () => new Set();
	off.a.orphanSweep();
	assert.equal(off.signals.length, 0);
});

test("orphans are off by default and unknown launchd state ends nothing", () => {
	const rows = [[700, 1, "S", T1, "node --test orphan"]];
	const off = setup(rows);
	off.a.step(1, "cpu");
	assert.equal(off.signals.length, 0);
	const unknown = setup(rows, { endOrphans: true });
	unknown.a.sys.launchdPids = () => null;
	unknown.a.step(1, "cpu");
	assert.equal(unknown.signals.length, 0);
});

test("dry run never resumes either", () => {
	const live = setup();
	live.a.step(4, "cpu");
	const dry = new Actors({ cfg: { ...live.cfg, dryRun: true }, sys: live.a.sys, readProcesses: live.a.readProcesses, log: () => {} });
	live.signals.length = 0;
	dry.resume({ all: true });
	assert.equal(live.signals.length, 0);
});

test("labels keep program paths that contain a space", () => {
	const exe = "/home/u/Library/Application Support/Claude/claude-code/claude.app/Contents/MacOS/claude";
	const exists = (p) => p === exe;
	assert.equal(label(`${exe} plugin test .`, exists), "claude");
	assert.equal(label("/bin/zsh -c x", () => true), "zsh");
});

// Three plugin test runs of one kind, oldest to newest, under a session.
const PLUGIN = "^claude plugin test \\.$";
function pluginWorld() {
	return [
		[100, 1, "S", T1, "/Applications/Claude.app/Contents/MacOS/claude --output-format stream-json"],
		[300, 100, "S", T1, "claude plugin test ."],
		[301, 300, "S", T1, "claude plugin test --file a"],
		[310, 100, "S", T2, "claude plugin test ."],
		[311, 310, "S", T2, "claude plugin test --file a"],
		[320, 100, "S", T3, "claude plugin test ."],
		[321, 320, "S", T3, "claude plugin test --file a"],
	];
}
const stops = (signals) => signals.filter(([, s]) => s === "SIGSTOP").map(([p]) => p).sort((a, b) => a - b);
const conts = (signals) => signals.filter(([, s]) => s === "SIGCONT").map(([p]) => p).sort((a, b) => a - b);

test("cap 1 with three plugin runs pauses the two newest, marked as cap pauses", () => {
	const { a, signals, cfg, lines } = setup(pluginWorld(), { kindCaps: { [PLUGIN]: 1 } });
	a.capCheck();
	assert.deepEqual(stops(signals), [310, 311, 320, 321]);
	const rec = readRecord(cfg.statePath);
	assert.deepEqual(rec.runs.map((r) => [r.rootPid, r.reason, r.kind]).sort(), [[310, "cap", PLUGIN], [320, "cap", PLUGIN]]);
	const logged = lines.filter((l) => l.action === "cap-pause");
	assert.equal(logged.length, 2);
	assert.equal(logged[0].kind, PLUGIN);
	assert.equal(logged[0].cap, 1);
	assert.equal(logged[0].live, 3);
	assert.equal(logged[1].running, 1);
	signals.length = 0;
	a.capCheck();
	assert.equal(signals.length, 0, "at the cap: nothing more to do");
});

test("a never-touch run counts toward the cap but is never paused", () => {
	const rows = [...pluginWorld(), [330, 100, "S", T3, "claude plugin test ."], [331, 330, "S", T3, "claude -p check"]];
	const { a, signals } = setup(rows, { kindCaps: { [PLUGIN]: 1 } });
	a.capCheck();
	assert.deepEqual(stops(signals), [300, 301, 310, 311, 320, 321], "the never-touch run fills the one slot");
	assert.ok(!signals.some(([p]) => p === 330 || p === 331));
});

test("when a run finishes, the oldest capped run resumes, one per check", () => {
	const { a, state, signals, cfg } = setup(pluginWorld(), { kindCaps: { [PLUGIN]: 1 } });
	a.capCheck();
	state.rows = state.rows.filter((r) => r[0] !== 300 && r[0] !== 301);
	signals.length = 0;
	a.capCheck();
	assert.deepEqual(conts(signals), [310, 311], "oldest capped run first");
	assert.deepEqual(readRecord(cfg.statePath).runs.map((r) => r.rootPid), [320]);
	signals.length = 0;
	a.capCheck();
	assert.equal(signals.length, 0, "back at the cap");
});

test("a held run starts its turn only while the Mac is cool, never during an incident", () => {
	const { a, state, signals } = setup(pluginWorld(), { kindCaps: { [PLUGIN]: 1 } });
	a.capCheck();
	state.rows = state.rows.filter((r) => r[0] !== 300 && r[0] !== 301);
	signals.length = 0;
	a.capCheck({ hot: true, cpu: 95 });
	a.capCheck({ hot: true, cpu: 40 }); // a memory incident at low CPU: still held
	assert.equal(signals.length, 0);
	a.capCheck({ hot: false });
	assert.deepEqual(conts(signals), [310, 311]);
});

test("a run paused for an incident keeps its kind's slot, so the cap holds a newer one instead of filling it", () => {
	const { a, signals, cfg } = setup(pluginWorld(), { kindCaps: { [PLUGIN]: 2 } });
	a.step(4, "cpu"); // step 4 pauses the newest run (320)
	assert.deepEqual(stops(signals), [320, 321]);
	signals.length = 0;
	a.capCheck({ hot: true });
	// 300, 310 running plus 320 paused for the incident make 3 for a cap of 2: 310 waits its turn.
	assert.deepEqual(stops(signals), [310, 311]);
	signals.length = 0;
	a.resume({ why: "cool" });
	assert.deepEqual(conts(signals), [320, 321], "the cool resume brings back the incident pause, not the cap hold");
	signals.length = 0;
	a.capCheck({ hot: false });
	assert.equal(signals.length, 0, "the kind is at its cap, so the held run keeps waiting");
});

test("a held run whose process exited is forgotten even while its kind is full", () => {
	const { a, state, cfg } = setup(pluginWorld(), { kindCaps: { [PLUGIN]: 1 } });
	a.capCheck();
	assert.equal(readRecord(cfg.statePath).runs.length, 2);
	state.rows = state.rows.filter((r) => r[0] !== 320 && r[0] !== 321); // one held run's session died
	a.capCheck({ hot: false });
	assert.deepEqual(readRecord(cfg.statePath).runs.map((e) => e.rootPid), [310]);
});

test("a restart keeps held runs held; stopping Virama still frees them", () => {
	const { a, signals, cfg } = setup(pluginWorld(), { kindCaps: { [PLUGIN]: 1 } });
	a.capCheck();
	signals.length = 0;
	a.resume({ all: true, keepCapHolds: true, why: "start" });
	assert.equal(signals.length, 0);
	assert.equal(readRecord(cfg.statePath).runs.length, 2);
	a.resume({ all: true, why: "stop" });
	assert.equal(readRecord(cfg.statePath).runs.length, 0);
});

test("the cool resume leaves a cap pause alone while its kind is full", () => {
	const { a, signals, cfg } = setup(pluginWorld(), { kindCaps: { [PLUGIN]: 1 } });
	a.capCheck();
	signals.length = 0;
	a.resume({ why: "cool" });
	assert.equal(signals.length, 0);
	assert.equal(readRecord(cfg.statePath).runs.length, 2);
	a.resume({ all: true, why: "stop" });
	assert.deepEqual(conts(signals), [310, 311, 320, 321], "resume-all still frees every run");
});

test("cap dry run logs but signals and records nothing", () => {
	const { a, signals, cfg, lines } = setup(pluginWorld(), { kindCaps: { [PLUGIN]: 1 }, dryRun: true });
	a.capCheck();
	assert.equal(signals.length, 0);
	assert.equal(readRecord(cfg.statePath).runs.length, 0);
	assert.ok(lines.filter((l) => l.action === "cap-pause").every((l) => l.result === "dry-run"));
});

test("no kindCaps: the cap check does nothing", () => {
	const { a, signals, lines } = setup(pluginWorld());
	a.capCheck();
	assert.equal(signals.length, 0);
	assert.equal(lines.length, 0);
});

test("an orphan that ignores the polite stop is force-ended on the next step 1", () => {
	const rows = [[700, 1, "S", T1, "node --test orphan"]];
	const { a, signals, lines } = setup(rows, { endOrphans: true });
	a.sys.launchdPids = () => new Set();
	let t = Date.parse(T3);
	a.now = () => t;
	const sent = () => signals.filter(([, s]) => s !== "SIGCONT");
	a.step(1, "memory");
	assert.deepEqual(sent(), [[700, "SIGTERM"]]);
	assert.ok(signals.some(([p, s]) => p === 700 && s === "SIGCONT"), "a paused orphan is woken so the stop lands");
	t += 5_000;
	a.step(1, "memory");
	assert.equal(sent().at(-1)[1], "SIGTERM", "too soon to force");
	t += 10_000;
	a.step(1, "memory");
	assert.deepEqual(sent().at(-1), [700, "SIGKILL"]);
	assert.ok(lines.some((l) => /force-ended/.test(l.result)));
});

test("git in a temp folder does not block a pause; git in a real repo does; unknown counts as real", () => {
	const rows = [
		[800, 100, "S", T3, "node --test suite"],
		[801, 800, "S", T3, "/usr/bin/git push origin feat"],
	];
	const run = (cwd) => {
		const { cfg, state } = setup(rows);
		return findRuns(table(state.rows), cfg, -1, { cwdOf: () => new Map(cwd ? [[801, cwd]] : []), isAlive: () => true }).find((r) => r.rootPid === 800);
	};
	assert.equal(run("/private/var/folders/xy/T/test-repo").pausable, true);
	assert.equal(run("/home/u/code/app").pausable, false);
	assert.equal(run(null).pausable, false);
});

test("a git process that exited before its folder was read does not block a pause", () => {
	const rows = [
		[800, 100, "S", T3, "node --test suite"],
		[801, 800, "S", T3, "/usr/bin/git rev-parse HEAD"],
	];
	const { cfg, state } = setup(rows);
	const procs = table(state.rows);
	const gone = findRuns(procs, cfg, -1, { cwdOf: () => new Map(), isAlive: () => false }).find((r) => r.rootPid === 800);
	assert.equal(gone.pausable, true);
	const live = findRuns(procs, cfg, -1, { cwdOf: () => new Map(), isAlive: () => true }).find((r) => r.rootPid === 800);
	assert.equal(live.pausable, false, "a live git with an unreadable folder still blocks");
});

test("Terminal is quit only when no tab is running a command, and an unknown state counts as busy", () => {
	const quit = [];
	const { a, lines } = setup(world(), { quitApps: ["Slack", "Terminal"] });
	a.sys.quitApp = (n) => quit.push(n) || true;
	a.sys.terminalBusy = () => true;
	a.step(2, "memory");
	assert.deepEqual(quit, ["Slack"]);
	assert.ok(lines.some((l) => l.action === "quit-apps" && l.kept?.includes("Terminal")));
	a.sys.terminalBusy = undefined;
	a.step(2, "memory");
	assert.deepEqual(quit, ["Slack", "Slack"], "no busy check available: Terminal is left alone");
	a.sys.terminalBusy = () => false;
	a.step(2, "memory");
	assert.deepEqual(quit, ["Slack", "Slack", "Slack", "Terminal"]);
});

test("lowerOnlyUnder: a run under a matching ancestor is lowered, never paused; off by default", () => {
	const off = setup();
	assert.equal(findRuns(table(off.state.rows), off.cfg, -1).find((r) => r.rootPid === 201).pausable, true);
	const on = setup(world(), { lowerOnlyUnder: ["stream-json"] });
	const runs = findRuns(table(on.state.rows), on.cfg, -1);
	assert.equal(runs.find((r) => r.rootPid === 201).pausable, false, "started under the Claude session");
	on.a.step(4, "cpu");
	assert.ok(!on.signals.some(([, s]) => s === "SIGSTOP"), "nothing under the session is paused");
});

test("a resume logs the memory a run held at pause and still holds at resume", () => {
	const { a, lines, state } = setup();
	a.readProcesses = () => parsePs(state.rows.map(([pid, ppid, stat, start, cmd]) => `${pid} ${ppid} ${stat} 1.0 ${pid === 301 ? 1048576 : 1024} ${start} ${cmd}`).join("\n"));
	a.step(4, "cpu");
	a.readProcesses = () => parsePs(state.rows.map(([pid, ppid, stat, start, cmd]) => `${pid} ${ppid} ${stat} 1.0 ${pid === 301 ? 262144 : 1024} ${start} ${cmd}`).join("\n"));
	a.resume();
	const r = lines.find((l) => l.action === "resume");
	assert.equal(r.memMbAtPause, 1026);
	assert.equal(r.memMbAtResume, 258);
});

test("quit-apps logs one summary line naming only apps that were open", () => {
	const { a, lines } = setup(world(), { quitApps: ["Slack", "Linear", "Calendar"] });
	a.sys.quitApp = (n) => (n === "Slack" ? "quit" : "not running");
	a.step(2, "memory");
	const q = lines.filter((l) => l.action === "quit-apps");
	assert.equal(q.length, 1);
	assert.deepEqual(q[0].quit, ["Slack"]);
	assert.equal(q[0].listed, 3);
});

test("lowering logs one summary line with the runs as detail", () => {
	const { a, lines } = setup();
	a.step(3, "cpu");
	const l = lines.filter((x) => x.action === "lower-bulk");
	assert.equal(l.length, 1);
	assert.ok(l[0].runs.length >= 3);
	assert.equal(l[0].processes, l[0].runs.reduce((n, r) => n + r.processes, 0));
});

test("the memory lever refuses any cause but memory, never overlaps, and logs its own failure", async () => {
	const { a, lines } = setup([[700, 1, "S", T1, "node --test left"]]);
	a.sys.launchdPids = () => new Set();
	a.sys.owners = () => new Map();
	for (const cause of ["cpu", "by hand", null]) await a.memoryLevers(cause);
	assert.equal(lines.length, 0);
	const first = a.memoryLevers("memory");
	await a.memoryLevers("memory"); // the first is still at work
	await first;
	assert.deepEqual(lines.map((l) => [l.action, l.result]), [["end-leftover-tests", "none found"]]);
	lines.length = 0;
	a.sys.launchdPids = () => {
		throw new Error("boom");
	};
	await a.memoryLevers("memory");
	assert.deepEqual(lines.map((l) => [l.action, l.result]), [["end-leftover-tests", "failed: boom"]]);
	assert.equal(a.leversBusy, false);
});

test("step 4 reads the process table once for lowering and pausing, and names the lowered runs from one folder read", () => {
	const { a, state } = setup();
	let reads = 0;
	const cwdCalls = [];
	a.readProcesses = () => (reads++, table(state.rows));
	a.sys.cwdOf = (pids) => (cwdCalls.push(pids), new Map());
	a.step(3, "cpu");
	assert.equal(cwdCalls.length, 1, "lowering asks for working folders once, for the names only");
	assert.equal(reads, 1);
	reads = 0;
	a.lowered.clear();
	a.step(4, "cpu");
	// One read serves lowering and the pick; the pause's second pass reads again for children forked meanwhile.
	assert.equal(reads, 2);
});

test("finding orphans asks for no working folders", () => {
	const { a, cfg } = setup(world(), { endOrphans: true });
	let cwdCalls = 0;
	a.sys.cwdOf = () => (cwdCalls++, new Map());
	a.sys.launchdPids = () => new Set();
	a.orphans();
	assert.equal(cwdCalls, 0);
	assert.ok(cfg.endOrphans);
});

test("a run with a process still stopped after resume stays on the record until it runs again", () => {
	const { a, state, cfg } = setup();
	a.step(4, "cpu");
	state.stickStopped = new Set([302]);
	a.resume();
	assert.deepEqual(readRecord(cfg.statePath).runs.map((r) => r.rootPid), [301], "the stuck run is kept, so a later resume tries again");
	state.stickStopped = null;
	a.resume();
	assert.equal(readRecord(cfg.statePath).runs.length, 0);
});

test("a cap hold of a kind that is no longer capped is freed", () => {
	const { a, signals, cfg } = setup(pluginWorld(), { kindCaps: { [PLUGIN]: 1 } });
	a.capCheck();
	assert.equal(readRecord(cfg.statePath).runs.length, 2);
	signals.length = 0;
	// The setting no longer caps the kind, read at the next start.
	const b = new Actors({ cfg: { ...cfg, kindCaps: {} }, sys: a.sys, readProcesses: a.readProcesses, log: () => {} });
	b.capCheck();
	assert.deepEqual(conts(signals), [310, 311, 320, 321]);
	assert.equal(readRecord(cfg.statePath).runs.length, 0);
});

test("a process asked to stop that outlives its orphaned run is still force-ended", () => {
	const rows = [
		[700, 1, "S", T1, "node --test orphan"],
		[701, 700, "S", T1, "node /x/a.test.mjs"],
	];
	const { a, state, signals } = setup(rows, { endOrphans: true });
	a.sys.launchdPids = () => new Set();
	let t = Date.parse(T3);
	a.now = () => t;
	a.orphanSweep();
	assert.deepEqual(signals.filter(([, s]) => s === "SIGTERM").map(([p]) => p).sort(), [700, 701]);
	// The root obeys; its child ignores the stop and is adopted by launchd, where it matches no bulk pattern.
	state.rows = [[701, 1, "S", T1, "node /x/a.test.mjs"]];
	t += 15_000;
	a.orphanSweep();
	assert.deepEqual(signals.at(-2), [701, "SIGKILL"]);
});

test("asking an orphan to stop again never pushes its force-end back", () => {
	const { a, signals } = setup([[700, 1, "S", T1, "node --test orphan"]], { endOrphans: true });
	a.sys.launchdPids = () => new Set();
	let t = Date.parse(T3);
	a.now = () => t;
	a.step(1, "memory");
	t += 5_000;
	a.orphanSweep();
	t += 6_000;
	a.orphanSweep();
	assert.deepEqual(signals.filter(([, s]) => s !== "SIGCONT").at(-1), [700, "SIGKILL"], "11 s after the first ask");
});

test("a cleanup command that fails after it started is logged as failed", () => {
	const { a, lines } = setup(world(), { deadWorkCommand: ["zclean", "--yes"] });
	let onExit;
	a.sys.run = (argv, opts) => ((onExit = opts?.onExit), true);
	a.step(1, "memory");
	assert.ok(lines.some((l) => l.action === "end-dead-work" && l.result === "started"));
	onExit(0);
	assert.equal(lines.filter((l) => l.result === "failed").length, 0);
	onExit(1);
	assert.deepEqual(lines.at(-1), { action: "end-dead-work", cause: "memory", tool: "zclean", result: "failed", exitCode: 1 });
});

test("an app that refuses to quit is logged as failed", () => {
	const { a, lines } = setup(world(), { quitApps: ["Slack"] });
	let onExit;
	a.sys.quitApp = (n, opts) => ((onExit = opts?.onExit), "quit");
	a.step(2, "memory");
	onExit(1);
	const last = lines.at(-1);
	assert.equal(last.result, "failed");
	assert.deepEqual(last.failed, ["Slack"]);
});

test("the cap reads git folders like the pause step: git in a temp folder does not keep a run from its cap", () => {
	const rows = [...pluginWorld(), [322, 320, "S", T3, "/usr/bin/git status"]];
	const { a, signals } = setup(rows, { kindCaps: { [PLUGIN]: 2 } });
	a.sys.cwdOf = (pids) => new Map(pids.map((p) => [p, "/private/tmp/test-repo"]));
	a.capCheck();
	assert.deepEqual(stops(signals), [320, 321, 322]);
});

test("a run that starts a protected process while it is paused is resumed and left running", () => {
	const { a, state, signals, cfg, lines } = setup(pluginWorld());
	const signal = a.sys.signal;
	a.sys.signal = (pid, sig) => {
		// The run calls a model between the read and the stop.
		if (sig === "SIGSTOP" && !state.rows.some((r) => r[0] === 322)) state.rows.push([322, 320, "S", T3, "claude -p check"]);
		return signal(pid, sig);
	};
	a.step(4, "cpu");
	assert.deepEqual(conts(signals), [320, 321]);
	assert.equal(readRecord(cfg.statePath).runs.length, 0);
	assert.match(lines.find((l) => l.action === "pause-bulk").result, /^left running/);
});

test("the real app quit reports a refusal through onExit", async () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-osa-"));
	// A stand-in osascript that refuses, so no real app is touched.
	writeFileSync(join(dir, "osascript"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	const path = process.env.PATH;
	process.env.PATH = `${dir}:${path}`;
	// The real run never holds Virama open, so the test keeps its own loop alive while it waits.
	const alive = setInterval(() => {}, 1000);
	try {
		const code = await new Promise((resolve) => assert.equal(realSys.quitApp("Nothing", { onExit: resolve }), "quit"));
		assert.equal(code, 1);
	} finally {
		clearInterval(alive);
		process.env.PATH = path;
	}
});

test("a cap pause that meets a protected process mid-pause leaves the run running", () => {
	const { a, state, signals, cfg, lines } = setup(pluginWorld(), { kindCaps: { [PLUGIN]: 2 } });
	const signal = a.sys.signal;
	a.sys.signal = (pid, sig) => {
		if (sig === "SIGSTOP" && !state.rows.some((r) => r[0] === 322)) state.rows.push([322, 320, "S", T3, "claude -p check"]);
		return signal(pid, sig);
	};
	a.capCheck();
	assert.deepEqual(conts(signals), [320, 321]);
	assert.equal(readRecord(cfg.statePath).runs.length, 0);
	assert.match(lines.find((l) => l.action === "cap-pause").result, /^left running/);
});

test("lower-bulk forgets processes that have exited, so its set stays small", () => {
	const { a, state } = setup();
	a.lowerBulk("cpu");
	const before = a.lowered.size;
	assert.ok(before > 0);
	state.rows = state.rows.filter((r) => ![200, 201, 202].includes(r[0])); // one test run exits
	a.lowerBulk("cpu");
	assert.equal(a.lowered.size, before - 2, "201 and 202 are gone from the set");
	assert.ok(![...a.lowered].some((k) => k.startsWith("201@") || k.startsWith("202@")));
});

test("the orphan check asks launchctl only when some run has lost its parent", () => {
	let asked = 0;
	const { a } = setup(world(), { endOrphans: true });
	a.sys.launchdPids = () => (asked++, new Set());
	a.orphanSweep();
	assert.equal(asked, 0, "every run has a live parent");
	const lost = setup([[700, 1, "S", T1, "node --test orphan"]], { endOrphans: true });
	lost.a.sys.launchdPids = () => (asked++, new Set());
	lost.a.orphanSweep();
	assert.equal(asked, 1);
});

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.mjs";
import { endLeftoverTests, parseOwners } from "../src/leftovers.mjs";
import { parsePs } from "../src/proc.mjs";
import { readRecord, writeRecord } from "../src/record.mjs";

const T1 = "Wed Nov 25 21:00:00 2026";
const T2 = "Wed Nov 25 21:05:00 2026";
const T3 = "Wed Nov 25 21:10:00 2026";
const DEAD = { pid: 900, session: "dead-session" };
const LIVE = { pid: 100, session: "live-session" };
const SHELL = "/bin/zsh -c source /home/u/.claude/shell-snapshots/s.sh && eval 'node --test test/'";
const FSE = "/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/FSEvents.framework/Versions/A/Support/fseventsd";

// pid, parent, state, start, command, session marks in its environment
const world = () => [
	[100, 1, "S", T1, "/opt/claude --output-format x", null],
	// The session 900 ended; its shell was adopted by launchd, and the test run lives on under it.
	[200, 1, "Ss", T2, SHELL, DEAD],
	[201, 200, "S", T2, "node --test test/", DEAD],
	[202, 201, "S", T2, "node /repo/a.test.mjs", DEAD],
	[203, 201, "S", T2, "node /repo/b.test.mjs", null],
	// The same shape under a live session.
	[300, 100, "Ss", T2, SHELL, LIVE],
	[301, 300, "S", T2, "node --test test/", LIVE],
	[302, 301, "S", T2, "node /repo/c.test.mjs", LIVE],
];

function setup(rows = world(), { cfg = {}, ignoreTerm = [], jobs = new Set(), stillHot = () => true, sys = {} } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "virama-left-"));
	const state = { rows: rows.map((r) => [...r]) };
	const signals = [];
	const lines = [];
	const waits = [];
	const run = () =>
		endLeftoverTests(
			{
				cfg: resolveConfig({ bulk: ["(^|/)node\\S* \\S*/prepush\\.mjs"], neverTouch: ["claude -p"], statePath: join(dir, "p.json"), ...cfg }, { home: dir }),
				readProcesses: () => parsePs(state.rows.map(([pid, ppid, stat, start, cmd]) => `${pid} ${ppid} ${stat} 1.0 102400 ${start} ${cmd}`).join("\n")),
				log: (l) => lines.push(l),
				stillHot,
				sys: {
					launchdPids: () => jobs,
					owners: () => new Map(state.rows.filter((r) => r[5]).map((r) => [r[0], r[5]])),
					wait: async (ms) => waits.push(ms),
					signal(pid, sig) {
						signals.push([pid, sig]);
						if (sig === "SIGKILL" || (sig === "SIGTERM" && !ignoreTerm.includes(pid))) state.rows = state.rows.filter((r) => r[0] !== pid);
						return true;
					},
					...sys,
				},
			},
			"memory",
		).then(() => lines.at(-1));
	return { run, state, signals, lines, waits, statePath: join(dir, "p.json") };
}
const hit = (signals) => [...new Set(signals.map(([p]) => p))].sort((a, b) => a - b);
const row = (pid, ppid, cmd, owner, start = T2) => [pid, ppid, "S", start, cmd, owner];
const live = row(100, 1, "/opt/claude --output-format x", null, T1);

/** The leftover of world(), with the marks of the given rows changed; asserts it is kept for `why`. */
async function keptFor(why, rows, opts) {
	const s = setup(rows, opts);
	const l = await s.run();
	assert.deepEqual(s.signals, [], why);
	assert.equal(l.result, "none found");
	assert.deepEqual(l.kept, { [why]: 1 });
}

test("a test run whose session ended is ended with its children, and the log says what it freed", async () => {
	const s = setup();
	const l = await s.run();
	assert.deepEqual(hit(s.signals), [201, 202, 203], "the run and its children, not the shell above them");
	assert.ok(s.signals.every(([, sig]) => sig === "SIGTERM" || sig === "SIGCONT"));
	assert.ok(s.signals.some(([p, sig]) => p === 201 && sig === "SIGCONT"), "a paused run is woken so the stop lands");
	assert.equal(l.action, "end-leftover-tests");
	assert.equal(l.cause, "memory");
	assert.equal(l.result, "ended");
	assert.equal(l.processes, 3);
	assert.equal(l.freedMemMb, 300);
	assert.deepEqual(l.runs, [{ run: "node", processes: 3, memMb: 300 }]);
	assert.deepEqual(l.kept, { "its session is live": 1 });
});

test("a chain process with no session id keeps the run", async () => {
	await keptFor("a session mark is missing", [row(200, 1, SHELL, { pid: 900, session: null }), row(201, 200, "node --test", DEAD)]);
	await keptFor("a session mark is missing", [row(200, 1, SHELL, DEAD), row(201, 200, "node --test", { pid: 900, session: null })]);
	await keptFor("a session mark is missing", [row(200, 1, SHELL, { pid: null, session: "dead-session" }), row(201, 200, "node --test", DEAD)]);
});

test("two session ids in one chain keep the run", async () => {
	await keptFor("two sessions in its chain", [row(200, 1, SHELL, { pid: 900, session: "other-session" }), row(201, 200, "node --test", DEAD)]);
});

test("a live session process keeps the run", async () => {
	await keptFor("its session is live", [live, row(200, 1, SHELL, LIVE), row(201, 200, "node --test", LIVE)]);
});

test("another live process that shows the session id keeps the run", async () => {
	// Its environment names the session, with no CLAUDE_PID: a tool the session started, still running.
	await keptFor("its session is live", [row(200, 1, SHELL, DEAD), row(201, 200, "node --test", DEAD), row(500, 1, "/usr/bin/some-tool", { pid: null, session: "dead-session" })]);
	// Its command line names the session.
	await keptFor("its session is live", [row(200, 1, SHELL, DEAD), row(201, 200, "node --test", DEAD), row(120, 1, "/opt/claude --resume dead-session", null, T3)]);
	// A leftover of the same ended session elsewhere is no proof that the session goes on.
	const s = setup([row(200, 1, SHELL, DEAD), row(201, 200, "node --test", DEAD), row(400, 1, SHELL, DEAD), row(401, 400, "node --test", DEAD)]);
	await s.run();
	assert.deepEqual(hit(s.signals), [201, 401]);
});

test("a live session whose id cannot be read keeps the run", async () => {
	// The run names the live session's process in CLAUDE_PID, but no session id can be read.
	await keptFor("its session is live", [live, row(201, 1, "node --test", { pid: 100, session: null })]);
});

test("a never-touch match below the run keeps the run", async () => {
	// The `node --test` process does not match; its child does.
	await keptFor("never touched", [row(200, 1, SHELL, DEAD), row(201, 200, "node --test", DEAD), row(202, 201, "ollama run small", DEAD)], { cfg: { neverTouch: ["(^|/)ollama "] } });
});

test("an app or the Outcome Factory engine in the run keeps it, through the shared judge", async () => {
	await keptFor("an app", [row(200, 1, SHELL, DEAD), row(201, 200, "node --test", DEAD), row(202, 201, "/Applications/Tool.app/Contents/MacOS/Tool", DEAD)]);
	await keptFor("the Outcome Factory engine", [row(200, 1, SHELL, DEAD), row(201, 200, "node --test", DEAD), row(202, 201, "node /x/Outcome Factory/engine/1.0.0/src/job-process.mjs", DEAD)]);
});

test("this lever never signals fseventsd", async () => {
	const s = setup([...world(), row(14, 1, FSE, DEAD), row(204, 201, FSE, DEAD)]);
	const l = await s.run();
	assert.ok(!hit(s.signals).includes(14) && !hit(s.signals).includes(204));
	assert.deepEqual(s.signals, [], "a run holding a system process is never touched");
	assert.deepEqual(l.kept, { "its session is live": 1, "never touched": 1 });
});

test("never a process of a live session: under it, detached from it, resumed, or holding one", async () => {
	const cases = {
		"under a live session": [live, row(301, 100, "node --test", LIVE)],
		"detached from a live session: adopted by launchd, its session still runs": [live, row(300, 1, SHELL, LIVE), row(301, 300, "node --test", LIVE)],
		"adopted directly": [live, row(301, 1, "node --test", LIVE)],
		"started in the same second as its session": [row(100, 1, "/opt/claude", null, T2), row(301, 1, "node --test", LIVE)],
		"an ended inner session under a live outer one": [live, row(110, 100, "node --test", DEAD)],
		"the ended session was resumed, and its new process names the session": [row(120, 1, "/opt/claude --resume dead-session", null, T3), row(301, 1, "node --test", DEAD)],
		"the ended session was resumed, and a process of the new one names it": [row(130, 1, "/opt/claude", null, T3), row(131, 130, "sleep 5", { pid: 130, session: "dead-session" }, T3), row(301, 1, "node --test", DEAD)],
		"its children belong to a live session": [live, row(301, 1, "node --test", DEAD), row(302, 301, "node x.mjs", LIVE)],
		"a session runs inside it": [row(301, 1, "node --test", DEAD), row(302, 301, "/opt/codex exec go", null)],
		"its tree calls a model": [row(301, 1, "node --test", DEAD), row(302, 301, "claude -p go", DEAD)],
	};
	for (const [name, rows] of Object.entries(cases)) {
		const s = setup(rows);
		const l = await s.run();
		assert.deepEqual(s.signals, [], name);
		assert.equal(l.result, "none found", name);
	}
});

test("a run with no proof that a session owned it and ended is left alone", async () => {
	const cases = {
		"a person's own run": [row(301, 1, "node --test", null)],
		"a run in tmux": [row(10, 1, "tmux new", DEAD), row(11, 10, "-zsh", DEAD), row(301, 11, "node --test", DEAD)],
		"a service a dead session once started": [row(10, 1, "node /srv/daemon.mjs", DEAD), row(301, 10, "node --test", DEAD)],
		"a shell above with no owner": [row(10, 1, SHELL, null), row(301, 10, "node --test", DEAD)],
		"a parent missing from the table": [row(301, 777, "node --test", DEAD)],
		"not a test run": [row(301, 1, "node server.mjs --test", DEAD), row(302, 1, "grep node --test", DEAD)],
	};
	for (const [name, rows] of Object.entries(cases)) {
		const s = setup(rows);
		await s.run();
		assert.deepEqual(s.signals, [], name);
	}
	const job = setup([row(301, 1, "node --test", DEAD)], { jobs: new Set([301]) });
	await job.run();
	assert.deepEqual(job.signals, [], "a launchd job");
	for (const sys of [{ launchdPids: () => null }, { owners: () => null }]) {
		const s = setup(world(), { sys });
		assert.match((await s.run()).result, /^skipped/);
		assert.deepEqual(s.signals, [], "an unreadable state ends nothing");
	}
	assert.deepEqual(await setup([live]).run(), { action: "end-leftover-tests", cause: "memory", result: "none found", kept: {} });
});

test("a run under a leftover bulk command counts, and a reused owner pid does not keep it", async () => {
	const s = setup([
		[900, 1, "S", T3, "/usr/bin/unrelated", null], // the dead session's number, taken by a later process
		[10, 1, "Ss", T2, SHELL, DEAD],
		[11, 10, "S", T2, "node tools/prepush.mjs", DEAD],
		[12, 11, "S", T2, "node tools/test-pool.mjs", DEAD],
		[13, 12, "S", T2, "/opt/node/bin/node --test --test-force-exit a.test.mjs", DEAD],
	]);
	await s.run();
	assert.deepEqual(hit(s.signals), [13]);
});

test("a run that ignores the stop is force-ended after the wait, only while the Mac is still hot on memory", async () => {
	const s = setup(world(), { ignoreTerm: [201] });
	const l = await s.run();
	assert.deepEqual(s.signals.filter(([, sig]) => sig === "SIGKILL"), [[201, "SIGKILL"]]);
	assert.ok(s.waits[0] >= 10_000);
	assert.equal(l.forced, 1);
	assert.equal(l.freedMemMb, 300);
	const cool = setup(world(), { ignoreTerm: [201], stillHot: () => false });
	const c = await cool.run();
	assert.ok(!cool.signals.some(([, sig]) => sig === "SIGKILL"));
	assert.equal(c.result, "asked to stop; some still running");
	assert.equal(c.freedMemMb, 200, "only what is really gone counts");
});

test("the proof is read again just before each end: a session back before the stop, or during the wait, keeps its run", async () => {
	const resumed = row(120, 1, "/opt/claude --resume dead-session", null, T3);
	// The session comes back after the run was judged ended, before the polite stop.
	let reads = 0;
	const early = setup(world(), {
		sys: {
			owners: () => {
				if (reads++ === 0) early.state.rows.push(resumed);
				return new Map(early.state.rows.filter((r) => r[5]).map((r) => [r[0], r[5]]));
			},
		},
	});
	const e = await early.run();
	assert.deepEqual(early.signals, [], "no stop once the session is live again");
	assert.equal(e.processes, 0);
	assert.equal(e.keptOnRecheck, 3);
	// The session comes back during the wait before the force-end.
	const late = setup(world(), { ignoreTerm: [201], sys: { wait: async () => late.state.rows.push(resumed) } });
	const l = await late.run();
	assert.ok(!late.signals.some(([, sig]) => sig === "SIGKILL"), "no force-end once the session is live again");
	assert.equal(l.forced, 0);
	assert.equal(l.keptOnRecheck, 1);
	assert.equal(l.result, "asked to stop; some still running");
	// Marks that cannot be read again end nothing more.
	let n = 0;
	const blind = setup(world(), { ignoreTerm: [201], sys: { owners: () => (n++ < 2 ? new Map(blind.state.rows.filter((r) => r[5]).map((r) => [r[0], r[5]])) : null) } });
	await blind.run();
	assert.ok(blind.signals.some(([, sig]) => sig === "SIGTERM"));
	assert.ok(!blind.signals.some(([, sig]) => sig === "SIGKILL"), "an unreadable recheck forces nothing");
});

test("a pid reused between the check and the stop is never signalled", async () => {
	const s = setup(world(), {
		sys: {
			owners: () => {
				const m = new Map(s.state.rows.filter((r) => r[5]).map((r) => [r[0], r[5]]));
				const r = s.state.rows.find((x) => x[0] === 202);
				Object.assign(r, { 3: T3, 4: "/usr/bin/unrelated" });
				return m;
			},
		},
	});
	await s.run();
	assert.ok(!hit(s.signals).includes(202));
});

test("an ended run leaves the pause record", async () => {
	const s = setup();
	writeRecord(s.statePath, { runs: [{ id: "a", rootPid: 201, startKey: T2 }, { id: "b", rootPid: 301, startKey: T2 }] });
	await s.run();
	assert.deepEqual(readRecord(s.statePath).runs.map((r) => r.id), ["b"]);
});

test("a dry run and endLeftoverTests: false end nothing", async () => {
	const dry = setup(world(), { cfg: { dryRun: true } });
	const l = await dry.run();
	assert.equal(l.result, "dry-run");
	assert.deepEqual(l.runs, [{ run: "node", processes: 3, memMb: 300 }]);
	assert.deepEqual(dry.signals, []);
	const off = setup(world(), { cfg: { endLeftoverTests: false } });
	assert.equal(await off.run(), undefined);
	assert.deepEqual(off.signals, []);
});

test("the session marks are read from the environment only, never from the command line", () => {
	const procs = parsePs(
		[
			`10 1 S 1.0 ${T1} node --test`,
			`11 1 S 1.0 ${T1} node --test CLAUDE_PID=5`,
			`12 1 S 1.0 ${T1} node --test`,
			`13 1 S 1.0 ${T1} node --test`,
			`14 1 S 1.0 ${T1} node --test`,
			`15 1 S 1.0 ${T1} node --test`,
			`16 1 S 1.0 ${T1} node --test`,
		].join("\n"),
	);
	const out = parseOwners(
		[
			`   10 ${T1}     node --test PATH=/bin CLAUDE_CODE_SESSION_ID=abc-1 CLAUDE_PID=42 X=1`,
			`11 ${T1} node --test CLAUDE_PID=5 PATH=/bin`, // in the command line, not the environment
			`12 ${T1} node --test NOTE=see CLAUDE_PID=7 CLAUDE_PID=42`, // two answers: unknown
			`13 ${T3} node --test CLAUDE_PID=42`, // another process by now
			`14 ${T1} node other CLAUDE_PID=42`, // another command by now
			`15 ${T1} node --test CLAUDE_CODE_SESSION_ID=xyz-2`, // only the session id
			`16 ${T1} node --test CLAUDE_PID=5 PATH=/bin`, // only the process number
		].join("\n"),
		procs,
	);
	assert.deepEqual([...out], [
		[10, { pid: 42, session: "abc-1" }],
		[15, { pid: null, session: "xyz-2" }],
		[16, { pid: 5, session: null }],
	]);
});

test("the real environment read finds this test's own child and its marks", async () => {
	const { spawn } = await import("node:child_process");
	const { realLeftoverSys } = await import("../src/leftovers.mjs");
	const { readProcesses } = await import("../src/proc.mjs");
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { env: { PATH: "/usr/bin:/bin", CLAUDE_PID: "424242", CLAUDE_CODE_SESSION_ID: "virama-own-test" }, stdio: "ignore" });
	try {
		await new Promise((r) => setTimeout(r, 300));
		const owners = realLeftoverSys.owners(readProcesses());
		// `ps -E` is macOS's; elsewhere the read fails, and an unreadable state ends nothing.
		if (process.platform === "darwin") assert.deepEqual(owners.get(child.pid), { pid: 424242, session: "virama-own-test" });
		else assert.ok(owners === null || owners instanceof Map);
	} finally {
		child.kill("SIGKILL");
	}
	const failing = () => {
		throw new Error("no ps");
	};
	assert.equal(realLeftoverSys.owners([], failing), null, "an unreadable environment is null, so nothing is ended");
	assert.equal(await realLeftoverSys.wait(1), undefined);
});

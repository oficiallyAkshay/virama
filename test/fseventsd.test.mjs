import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installSpotlight, installSudoers, SPOTLIGHT_SUDOERS_PATH, SUDOERS_PATH, sudoersRule } from "../src/agent.mjs";
import { resolveConfig } from "../src/config.mjs";
import { createDaemon } from "../src/daemon.mjs";
import { createFseventsd, LOG_SHOW, RESTART } from "../src/fseventsd.mjs";
import { memoryReading } from "../src/memreader.mjs";
import { fseventsdText } from "../src/tui/watch.mjs";

// Captured from `top -l 1 -stats pid,command,mem` on a Mac.
const topOf = (mem) => `Processes: 600 total, 2 running, 598 sleeping, 2874 threads
PhysMem: 14G used (3301M wired, 2197M compressor), 1343M unused.

PID    COMMAND          MEM
99955  searchpartyusera 14M
14256  fseventsd        ${mem}
`;
const LOG_LINES = `Timestamp               Ty Process[PID:TID]
2026-12-02 21:12:10.964 A  fseventsd[14256:1123e1d0] (libsystem_info.dylib) Resolve user group list
2026-12-02 21:13:24.190 E  fseventsd[14256:1123efa7] failed to send message to client
2026-12-02 21:13:30.007 E  fseventsd[14256:11240534] SLOWDOWN: client is slow
`;

function setup(extra = {}) {
	const home = mkdtempSync(join(tmpdir(), "virama-fsev-"));
	const cfg = resolveConfig(extra, { home });
	const state = { mem: "600M", restartCode: 0, t: 1_000_000, timers: [], runs: [], lines: [] };
	const sys = {
		run(argv, opts = {}) {
			state.runs.push(argv);
			if (argv === LOG_SHOW) writeFileSync(opts.outFile, LOG_LINES);
			if (state.startFails && argv === RESTART) return false;
			opts.onExit?.(argv === RESTART ? state.restartCode : 0);
			return true;
		},
	};
	// The daemon's one `top` reader, counted: fseventsd runs no `top` of its own.
	const readTop = async () => (state.tops++, state.mem === null ? null : topOf(state.mem));
	const readMb = async () => {
		const text = await readTop();
		return text === null ? null : memoryReading(text).fseventsdMb;
	};
	state.tops = 0;
	const deps = { sys, readTop, readMb, log: (l) => state.lines.push(l), now: () => state.t, later: (fn) => state.timers.push(fn) };
	const f = createFseventsd(cfg, deps);
	// The minute's reading, as the daemon hands it over.
	f.read = () => f.sample(state.mem === null ? null : memoryReading(topOf(state.mem)).fseventsdMb);
	return { cfg, home, state, deps, f };
}

const restarts = (s) => s.runs.filter((a) => a === RESTART).length;

test("top's MEM column, compressed memory included, reads as MB", () => {
	const mb = (text) => memoryReading(text).fseventsdMb;
	assert.equal(mb(topOf("9792K")), 10);
	assert.equal(mb(topOf("5087M+")), 5087);
	assert.equal(mb(topOf("1.5G-")), 1536);
	assert.equal(mb(topOf("2097152B")), 2);
	assert.equal(mb("PID COMMAND MEM\n1 launchd 20M\n"), null);
});

test("a reading above fseventsdRestartMb restarts fseventsd once", async () => {
	const { f, state } = setup();
	f.read();
	assert.equal(restarts(state), 1);
	assert.ok(state.runs.indexOf(LOG_SHOW) < state.runs.indexOf(RESTART), "the cause is saved before the restart");
	state.mem = "12M";
	await state.timers.shift()();
	const done = state.lines.find((l) => l.action === "fseventsd-restart");
	assert.deepEqual([done.result, done.beforeMb, done.afterMb], ["restarted", 600, 12]);
	assert.equal(f.state().mb, 12);
	assert.equal(f.state().lastRestartAt, new Date(state.t).toISOString());
});

test("a second restart within fseventsdRestartMinGapSec does not run", () => {
	const { f, state, cfg, deps } = setup();
	f.read();
	state.t += 3599_000;
	f.read();
	assert.equal(restarts(state), 1);
	// A Virama restart reads the last attempt back, so it cannot shorten the gap.
	const again = createFseventsd(cfg, deps);
	again.sample(memoryReading(topOf(state.mem)).fseventsdMb);
	assert.equal(restarts(state), 1);
	state.t += 1000;
	f.read();
	assert.equal(restarts(state), 2, "after the gap it may run again");
});

test("a failed restart is logged once and waits for the gap", () => {
	const { f, state } = setup();
	state.restartCode = 1;
	f.read();
	f.read();
	assert.equal(restarts(state), 1);
	assert.deepEqual(state.lines.filter((l) => l.action === "fseventsd-restart").map((l) => l.result), ["failed: 1"]);
	const s2 = setup();
	s2.state.startFails = true;
	s2.f.read();
	assert.deepEqual(s2.state.lines.filter((l) => l.action === "fseventsd-restart").map((l) => l.result), ["failed to start"]);
});

test("a reading above fseventsdLogMb saves the fseventsd log lines", () => {
	const { f, state, home } = setup();
	state.mem = "150M";
	f.read();
	f.read();
	assert.equal(state.runs.filter((a) => a === LOG_SHOW).length, 1, "once per crossing");
	assert.equal(restarts(state), 0);
	const saved = readFileSync(join(home, ".virama", "fseventsd-clients.log"), "utf8");
	assert.match(saved, /fseventsd 150 MB/);
	assert.match(saved, /failed to send/);
	assert.match(saved, /SLOWDOWN/);
	assert.doesNotMatch(saved, /Resolve user group list/);
	assert.ok(!existsSync(join(home, ".virama", "fseventsd-log.txt")), "the raw lines are not kept");
	assert.deepEqual(state.lines.map((l) => [l.action, l.lines]), [["fseventsd-log", 2]]);
	state.mem = "50M";
	f.read();
	state.mem = "150M";
	f.read();
	assert.equal(state.runs.filter((a) => a === LOG_SHOW).length, 2, "a new crossing saves again");
});

test("a dry run and fseventsdRestart: false restart nothing", () => {
	const dry = setup({ dryRun: true });
	dry.f.read();
	assert.equal(restarts(dry.state), 0);
	assert.ok(dry.state.lines.some((l) => l.action === "fseventsd-restart" && l.result === "dry-run"));
	assert.equal(dry.f.state().lastRestartAt, null);
	const off = setup({ fseventsdRestart: false });
	off.f.read();
	assert.equal(restarts(off.state), 0);
	assert.equal(off.f.state().limitMb, null);
	const gone = setup();
	for (const mem of [null, "x"]) {
		gone.state.mem = mem;
		gone.f.read();
		assert.deepEqual([gone.f.state().mb, restarts(gone.state)], [null, 0], "no reading, no action");
	}
});

test("the only root commands are the fseventsd restart and the Spotlight helper", async () => {
	// Every command the code runs with sudo, read from the source.
	const root = new URL("..", import.meta.url).pathname;
	const files = [...readdirSync(join(root, "src"), { recursive: true }).map((f) => join("src", f)), ...readdirSync(join(root, "bin")).map((f) => join("bin", f))].filter((f) => f.endsWith(".mjs"));
	const found = [];
	const admin = [];
	for (const f of files) {
		readFileSync(join(root, f), "utf8").split("\n").forEach((line) => {
			if (/["'`](\/usr\/bin\/)?sudo["'` ]/.test(line)) found.push(`${f}: ${line.trim()}`);
			if (/with administrator privileges/.test(line)) admin.push(f);
		});
	}
	assert.deepEqual(found.map((l) => l.split(":")[0]).sort(), ["src/agent.mjs", "src/agent.mjs", "src/fseventsd.mjs", "src/spotlight.mjs"]);
	// The Spotlight installer's root steps run behind the macOS admin prompt: the helper and its rule, and nothing else.
	assert.deepEqual(admin, ["src/agent.mjs"]);
	const scratch = () => mkdtempSync(join(tmpdir(), "virama-sudo-"));
	const spot = installSpotlight({ user: "someone", home: scratch(), dir: scratch(), run: () => {} });
	assert.deepEqual(spot.steps.map((a) => [a[0], a.at(-1)]), [["/bin/mkdir", "/Library/PrivilegedHelperTools"], ["/usr/bin/install", "/Library/PrivilegedHelperTools/virama-spotlight-exclude"], ["/usr/sbin/visudo", spot.steps[2].at(-1)], ["/usr/bin/install", SPOTLIGHT_SUDOERS_PATH]]);
	assert.deepEqual(RESTART, ["sudo", "-n", "/usr/bin/killall", "fseventsd"]);
	// The single allowed exception: the installer's one password step, which writes the rule and nothing else.
	const steps = [];
	const r = installSudoers({ user: "someone", dir: mkdtempSync(join(tmpdir(), "virama-sudo-")), run: (argv) => steps.push([...argv]) });
	assert.equal(r.path, SUDOERS_PATH);
	assert.deepEqual(steps.map((a) => a.slice(0, 3)), [["sudo", "/usr/sbin/visudo", "-cf"], ["sudo", "/usr/bin/install", "-m"]]);
	assert.equal(steps[1].at(-1), "/etc/sudoers.d/virama-fseventsd");
	assert.equal(sudoersRule("someone"), "someone ALL=(root) NOPASSWD: /usr/bin/killall fseventsd\n");
	assert.throws(() => sudoersRule("a b ALL=(ALL) ALL"), /not a user name/);
	assert.throws(() => installSudoers({ user: "someone", dir: mkdtempSync(join(tmpdir(), "virama-sudo-")), run: () => { throw new Error("visudo refused"); } }), /visudo refused/);
	// What the daemon runs while fseventsd is far past its limit: the restart is its only sudo command.
	const s = setup();
	const d = createDaemon(s.cfg, { ...s.deps, openFiles: async () => new Map(), readProcesses: () => [], readCpu: () => 10, readPressure: () => ({ level: 1, ok: true }), readSwap: () => null, readMemory: () => null, getuid: () => 501 });
	d.check();
	await d.refresh();
	assert.deepEqual(s.state.runs.filter((a) => a[0] === "sudo"), [RESTART]);
});

test("the live file carries fseventsd's memory, limit and last restart, and watch shows them", async () => {
	const s = setup();
	let cpu = 10;
	const lines = [];
	const cfg = resolveConfig({ intervalSec: 1, holdSec: 1, actSec: 1 }, { home: s.home });
	const d = createDaemon(cfg, { ...s.deps, openFiles: async () => new Map(), log: (l) => lines.push(l), readProcesses: () => [], readCpu: () => cpu, readPressure: () => ({ level: 1, ok: true }), readSwap: () => null, readMemory: () => null, getuid: () => 501 });
	d.check();
	await d.refresh();
	s.state.mem = "20M";
	await s.state.timers.shift()();
	cpu = 95;
	d.check();
	const live = JSON.parse(readFileSync(cfg.livePath, "utf8"));
	assert.deepEqual(live.fseventsd, { mb: 20, limitMb: 500, lastRestartAt: new Date(s.state.t).toISOString() });
	assert.equal(lines.find((l) => l.action === "hot-report").fseventsdMb, 20);
	assert.match(fseventsdText(live.fseventsd), /^ · fseventsd 20 MB \/ 500 MB · restarted \d/);
	assert.equal(fseventsdText({ mb: 7, limitMb: null, lastRestartAt: null }), " · fseventsd 7 MB");
});

test("the daemon runs top once a minute, and fseventsd reads that one run", async () => {
	const s = setup();
	s.state.mem = "150M"; // over fseventsdLogMb, under the restart limit: no restart reading
	let t = 0;
	const cfg = resolveConfig({ intervalSec: 10 }, { home: s.home });
	const d = createDaemon(cfg, { ...s.deps, openFiles: async () => new Map(), mono: () => t, readProcesses: () => [], readCpu: () => 10, readPressure: () => ({ level: 1, ok: true }), readSwap: () => null, readMemory: () => null, getuid: () => 501 });
	for (let i = 0; i < 12; i++, t += 10_000) {
		d.check();
		await new Promise((r) => setImmediate(r)); // the background reading finishes
	}
	assert.equal(s.state.tops, 2, "one reading in each of the two minutes");
	assert.deepEqual(s.state.runs.filter((a) => a[0] === "top"), [], "no second top for fseventsd");
	d.check();
	assert.equal(JSON.parse(readFileSync(cfg.livePath, "utf8")).fseventsd.mb, 150, "fseventsd's memory comes from the shared reading");
	assert.equal(s.state.runs.filter((a) => a === LOG_SHOW).length, 1, "the shared reading drives the log save");
});

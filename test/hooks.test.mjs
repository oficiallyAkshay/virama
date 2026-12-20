import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { killGroup, realSys } from "../src/actors.mjs";
import { resolveConfig } from "../src/config.mjs";
import { createDaemon } from "../src/daemon.mjs";
import { createHooks } from "../src/hooks.mjs";

const SCRIPTS = { onHot: ["hot.sh"], onCPUHot: ["cpu-hot.sh"], onRAMHot: ["ram-hot.sh"], onCold: ["cold.sh"], onCPUCold: ["cpu-cold.sh"], onRAMCold: ["ram-cold.sh"] };

function cfgOf(extra = {}) {
	const dir = mkdtempSync(join(tmpdir(), "virama-hooks-"));
	return resolveConfig({ intervalSec: 1, holdSec: 3, memCoolSec: 3, actSec: 1, ...SCRIPTS, ...extra }, { home: dir });
}

function fakeSys() {
	const runs = [];
	return { runs, run: (argv, opts) => runs.push({ argv, opts }) > 0 };
}

// A ref'd timer keeps the test alive while a detached child runs.
async function waitFor(cond, ms = 5000) {
	const until = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > until) throw new Error("timed out waiting");
		await new Promise((r) => setTimeout(r, 25));
	}
}

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("each event runs once per change", () => {
	const sys = fakeSys();
	const lines = [];
	const observe = createHooks(cfgOf(), { sys, log: (l) => lines.push(l), getuid: () => 501 });
	const feed = (n, cpu, pressure) => Array.from({ length: n }, () => observe({ cpu, pressure })).flat();
	assert.deepEqual(feed(1, 10, 1), []);
	assert.deepEqual(feed(2, 95, 1), [], "two hot readings are under the hold");
	assert.deepEqual(feed(1, 50, 1), [], "a reading between the marks breaks the streak");
	assert.deepEqual(feed(5, 95, 1), ["cpu-hot", "hot"], "CPU turns hot once, and the Mac with it");
	assert.deepEqual(feed(4, 95, 2), ["ram-hot"], "memory turns hot while the Mac is already hot: no second hot");
	assert.deepEqual(feed(4, 10, 2), ["cpu-cold"], "CPU cold while memory is hot: the Mac is not cold");
	assert.deepEqual(feed(4, 10, 1), ["ram-cold", "cold"]);
	assert.deepEqual(feed(4, 10, 1), []);
	assert.deepEqual(sys.runs.map((r) => r.argv[0]), ["cpu-hot.sh", "hot.sh", "ram-hot.sh", "cpu-cold.sh", "ram-cold.sh", "cold.sh"]);
	const first = sys.runs[0].opts;
	assert.equal(first.env.VIRAMA_EVENT, "cpu-hot");
	assert.equal(first.env.VIRAMA_CPU, "95");
	assert.equal(first.env.VIRAMA_PRESSURE, "1");
	assert.equal(first.timeoutMs, 60_000);
	assert.ok(lines.every((l) => l.action === "script" && l.result === "started"));
	first.onExit(0);
	first.onExit(3);
	first.onExit("timeout");
	assert.deepEqual(lines.slice(-3).map((l) => l.result), ["done", "failed: 3", "ended at 60 s"]);
});

test("an event with no script set runs nothing, and a failed start is logged", () => {
	const lines = [];
	const observe = createHooks(cfgOf({ onHot: null, onCPUHot: null }), { sys: { run: () => false }, log: (l) => lines.push(l), getuid: () => 501 });
	for (const cpu of [10, 10, 10, 95, 95, 95]) observe({ cpu, pressure: 1 });
	assert.deepEqual(lines, []);
	for (let i = 0; i < 3; i++) observe({ cpu: 95, pressure: 2 });
	assert.deepEqual(lines.map((l) => [l.event, l.result]), [["ram-hot", "failed to start"]]);
});

test("no script runs on the first reading", () => {
	const sys = fakeSys();
	const observe = createHooks(cfgOf(), { sys, log: () => {}, getuid: () => 501 });
	assert.deepEqual(observe({ cpu: 99, pressure: 4 }), [], "a hot first reading only sets the start state");
	for (let i = 0; i < 5; i++) assert.deepEqual(observe({ cpu: 99, pressure: 4 }), []);
	assert.equal(sys.runs.length, 0);
	const cold = [];
	for (let i = 0; i < 3; i++) cold.push(...observe({ cpu: 10, pressure: 1 }));
	assert.deepEqual(cold, ["cpu-cold", "ram-cold", "cold"]);
});

test("root and a dry run start no script", () => {
	for (const [extra, getuid, result] of [
		[{}, () => 0, "refused: root"],
		[{ dryRun: true }, () => 501, "dry-run"],
	]) {
		const sys = fakeSys();
		const lines = [];
		const observe = createHooks(cfgOf(extra), { sys, log: (l) => lines.push(l), getuid });
		for (const cpu of [10, 95, 95, 95]) observe({ cpu, pressure: 1 });
		assert.equal(sys.runs.length, 0, result);
		assert.deepEqual(lines.map((l) => l.result), [result, result], result);
	}
});

test("a script that hangs is ended, with its children, at scriptTimeoutSec", async () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-hang-"));
	const pidFile = join(dir, "child.pid");
	const lines = [];
	const cfg = cfgOf({ holdSec: 1, scriptTimeoutSec: 1, onCPUHot: ["sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`] });
	const observe = createHooks(cfg, { sys: realSys, log: (l) => lines.push(l) });
	observe({ cpu: 10, pressure: 1 });
	const started = Date.now();
	observe({ cpu: 95, pressure: 1 });
	await waitFor(() => lines.some((l) => l.result === "ended at 1 s"));
	const took = Date.now() - started;
	assert.ok(took >= 900 && took < 4000, `ended after ${took} ms`);
	const child = Number(readFileSync(pidFile, "utf8"));
	await waitFor(() => !alive(child), 3000);
	assert.equal(killGroup(2 ** 30), false, "a group that is gone is not an error");
});

test("a check is not delayed by a script", async () => {
	const cfg = cfgOf({ holdSec: 1, scriptTimeoutSec: 1, onCPUHot: ["sh", "-c", "sleep 5"] });
	const lines = [];
	let cpu = 10;
	// Only the script runs for real: the fseventsd reading is faked, so no test reads or restarts it.
	const sys = { run: (argv, opts) => (argv[0] === "sh" ? realSys.run(argv, opts) : true) };
	const d = createDaemon(cfg, { log: (l) => lines.push(l), readProcesses: () => [], readCpu: () => cpu, readPressure: () => ({ level: 1, ok: true }), readSwap: () => null, readMemory: () => null, sys, getuid: () => 501 });
	d.check();
	cpu = 95;
	const t0 = performance.now();
	d.check();
	const took = performance.now() - t0;
	assert.ok(took < 1000, `the check took ${took} ms`);
	assert.ok(lines.some((l) => l.action === "script" && l.event === "cpu-hot" && l.result === "started"));
	await waitFor(() => lines.some((l) => l.action === "script" && l.result === "ended at 1 s"));
});

test("the runner passes the environment, writes the output file and reports the exit code", async () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-run-"));
	const out = join(dir, "out.txt");
	const codes = [];
	assert.equal(realSys.run(["sh", "-c", "echo $VIRAMA_EVENT; exit 3"], { env: { ...process.env, VIRAMA_EVENT: "cold" }, outFile: out, onExit: (c) => codes.push(c) }), true);
	await waitFor(() => codes.length === 1);
	assert.deepEqual(codes, [3]);
	assert.equal(readFileSync(out, "utf8"), "cold\n");
	assert.equal(realSys.run(["sh", "-c", "exit 0"]), true, "no options: the dead-work command's call still works");
	assert.equal(realSys.run(["virama-no-such-program"], { onExit: (c) => codes.push(c) }), true);
	await waitFor(() => codes.length === 2);
	assert.equal(codes[1], "error");
	assert.equal(realSys.run(["sh"], { outFile: join(dir, "missing", "out.txt") }), false, "an output file that cannot open starts nothing");
});

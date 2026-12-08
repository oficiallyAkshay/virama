import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.mjs";
import { createDaemon } from "../src/daemon.mjs";
import { memoryPressure, memoryUse, readSysctl, SYSCTL_NAMES, swapUsedPct } from "../src/sensor.mjs";

const OUT = [
	"kern.memorystatus_vm_pressure_level: 2",
	"vm.swapusage: total = 2048.00M  used = 1024.00M  free = 1024.00M  (encrypted)",
	"kern.memorystatus_level: 40",
	"hw.memsize: 17179869184",
	"",
].join("\n");

test("one sysctl call reads every name, and each reading comes from it", () => {
	const calls = [];
	const values = readSysctl((names) => (calls.push(names), OUT));
	assert.deepEqual(calls, [SYSCTL_NAMES]);
	assert.deepEqual(memoryPressure(values), { level: 2, ok: true });
	assert.equal(swapUsedPct(values), 50);
	assert.deepEqual(memoryUse(values), { usedPct: 60, usedGb: 9.6, totalGb: 16 });
});

test("a missing name reads as unknown, not as a value", () => {
	const values = readSysctl(() => "hw.memsize: 17179869184\n");
	assert.deepEqual(memoryPressure(values), { level: 1, ok: false });
	assert.equal(swapUsedPct(values), null);
	assert.equal(memoryUse(values), null);
	assert.deepEqual(memoryPressure(readSysctl(() => "")), { level: 1, ok: false });
});

test("a daemon check starts one sysctl process for pressure, swap and memory", () => {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const cfg = resolveConfig({ statePath: join(dir, "p.json"), verdictPath: join(dir, "v"), intervalSec: 10 }, { home: dir });
	let calls = 0;
	const d = createDaemon(cfg, {
		log: () => {},
		readProcesses: () => [],
		readCpu: () => 10,
		readSysctl: () => (calls++, readSysctl(() => OUT)),
		readTop: async () => null,
		openFiles: async () => new Map(),
		sys: { signal: () => true, run: () => true },
	});
	const r = d.check();
	assert.equal(r.pressure, 2);
	assert.equal(calls, 1, "one sysctl call for the whole check");
	d.check();
	assert.equal(calls, 2, "a fresh reading each check");
});

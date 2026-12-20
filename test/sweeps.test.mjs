import assert from "node:assert/strict";
import { test } from "node:test";
import { SWEEP_CLASSES, sweepDay } from "../src/sweeps.mjs";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const ago = (min) => new Date(NOW - min * 60_000).toISOString();

test("the daily sweep line counts each class's sweeps and freed memory, and the hot minutes, of the last 24 hours", () => {
	const lines = [
		// Older than a day: left out.
		{ at: ago(25 * 60), action: "end-leftover-tests", result: "ended", processes: 9, freedMemMb: 5000 },
		{ at: ago(25 * 60), action: "reading", verdict: "hot", orphanSweeps: 6 },
		// The quiet orphan sweeps, counted on the minute readings, and the step-1 passes, logged each.
		{ at: ago(120), action: "reading", verdict: "hot", orphanSweeps: 6 },
		{ at: ago(119), action: "reading", verdict: "hot", orphanSweeps: 6 },
		{ at: ago(118), action: "reading", verdict: "cool", orphanSweeps: 5 },
		{ at: ago(118), action: "reading", verdict: "cool" },
		{ at: ago(117), action: "end-dead-work", cause: "sweep", result: "ended orphan", processes: 2, runs: [{ memMb: 300 }, { memMb: 50 }] },
		{ at: ago(116), action: "end-dead-work", cause: "cpu", result: "no orphaned bulk runs" },
		{ at: ago(115), action: "end-dead-work", cause: "cpu", result: "started", tool: "zclean" },
		// Every leftover-test and idle-tool-server pass logs a line, whatever it found.
		{ at: ago(110), action: "end-leftover-tests", result: "none found", kept: {} },
		{ at: ago(100), action: "end-leftover-tests", result: "ended", processes: 3, freedMemMb: 900 },
		{ at: ago(90), action: "end-idle-tool-servers", result: "none idle" },
		{ at: ago(80), action: "end-idle-tool-servers", result: "ended", processes: 2, freedMemMb: 120 },
		{ at: ago(70), action: "end-idle-tool-servers", result: "dry-run", runs: [{ memMb: 40 }] },
		{ at: ago(60), action: "fseventsd-restart", result: "restarted", beforeMb: 4000, afterMb: 300 },
		{ at: ago(50), action: "fseventsd-restart", result: "failed: 1", beforeMb: 4000 },
	];
	assert.deepEqual(sweepDay(lines, NOW), {
		action: "sweep-day",
		from: ago(24 * 60),
		to: ago(0),
		hotMin: 2,
		sweeps: { orphans: 18, leftoverTests: 2, idleToolServers: 3, fseventsd: 2 },
		freedMemMb: { orphans: 350, leftoverTests: 900, idleToolServers: 120, fseventsd: 3700 },
		logFrom: ago(25 * 60),
	});
});

test("a day with no sweep still writes its line, with every class at zero", () => {
	const day = sweepDay([], NOW);
	assert.deepEqual(Object.keys(day.sweeps), SWEEP_CLASSES);
	assert.deepEqual(Object.values(day.sweeps), [0, 0, 0, 0]);
	assert.deepEqual(Object.values(day.freedMemMb), [0, 0, 0, 0]);
	assert.equal(day.hotMin, 0);
	assert.equal(day.logFrom, null);
});

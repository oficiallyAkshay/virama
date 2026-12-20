import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.mjs";
import { createDaemon } from "../src/daemon.mjs";
import { SPELL_LIMIT_SEC, spellCheck, spellLine, spellTracker } from "../src/spells.mjs";

const T0 = Date.parse("2026-12-01T10:00:00Z");
const iso = (sec) => new Date(T0 + sec * 1000).toISOString();

// A daemon with a fake clock, fake readings and stand-in actors: every check is 10 s.
function daemon(pressures, during = [], settings = { memCoolSec: 30 }) {
	const dir = mkdtempSync(join(tmpdir(), "virama-"));
	const cfg = resolveConfig({ bulk: ["^node --test"], statePath: join(dir, "p.json"), verdictPath: join(dir, "v"), intervalSec: 10, actSec: 10, ...settings }, { home: dir });
	const lines = [];
	let t = 0;
	const actors = { paused: () => [], step() {}, resume() {}, capCheck() {}, idleToolServers() {}, memoryLevers: async () => {} };
	const d = createDaemon(cfg, {
		log: (l) => lines.push({ at: l.at ?? iso(t), ...l }),
		readLog: () => lines,
		now: () => T0 + t * 1000,
		readCpu: () => 10,
		readPressure: () => ({ level: pressures[t / 10], ok: true }),
		readSysctl: () => new Map(),
		readTop: async () => null,
		actors,
		sys: { run: () => true },
	});
	for (; t / 10 < pressures.length; t += 10) {
		for (const l of during.filter((x) => x.sec === t)) lines.push({ at: iso(t), ...l.line });
		d.check();
	}
	return lines;
}

test("a memory-hot spell writes one line with its start, end, length, freed memory and hand steps", () => {
	// Green, then yellow for 4 checks (hot after 3), then green for 3 checks (cool after 3).
	const lines = daemon([1, 2, 4, 2, 2, 1, 1, 1, 1], [
		{ sec: 30, line: { action: "end-leftover-tests", result: "ended", processes: 3, freedMemMb: 900 } },
		{ sec: 40, line: { action: "end-idle-tool-servers", result: "ended", processes: 2, freedMemMb: 120 } },
		{ sec: 40, line: { action: "pause-bulk", cause: "by hand", result: "paused", processes: 2 } },
	]);
	const spells = lines.filter((l) => l.action === "memory-spell");
	assert.equal(spells.length, 1);
	assert.deepEqual(spells[0], { at: iso(70), action: "memory-spell", start: iso(10), end: iso(50), lengthSec: 40, freedMemMb: 1020, byHand: 1 });
});

test("a dip to green under 2 minutes inside a hot spell keeps the verdict hot and the spell one", () => {
	const yellow = (n) => Array(n).fill(2);
	const green = (n) => Array(n).fill(1);
	// Default memCoolSec (120 s): hot after 3 checks, a 110 s green dip, hot again, then 120 s of green.
	const lines = daemon([1, ...yellow(5), ...green(11), ...yellow(3), ...green(13)], [
		{ sec: 30, line: { action: "end-leftover-tests", result: "ended", processes: 3, freedMemMb: 400 } },
		{ sec: 190, line: { action: "end-idle-tool-servers", result: "ended", processes: 1, freedMemMb: 50 } },
	], {});
	assert.deepEqual(lines.filter((l) => l.action === "verdict").map((l) => l.verdict), ["cool", "hot", "cool"]);
	const spells = lines.filter((l) => l.action === "memory-spell");
	assert.equal(spells.length, 1);
	assert.deepEqual(spells[0], { at: iso(310), action: "memory-spell", start: iso(10), end: iso(200), lengthSec: 190, freedMemMb: 450, byHand: 0 });
});

test("2 minutes of green turn the memory verdict cool", () => {
	const lines = daemon([1, 2, 2, 2, ...Array(12).fill(1)], [], {});
	assert.deepEqual(lines.filter((l) => l.action === "verdict").map((l) => [l.verdict, l.at]), [["cool", iso(0)], ["hot", iso(30)], ["cool", iso(150)]]);
	assert.equal(lines.filter((l) => l.action === "memory-spell").length, 1);
});

test("the daily check runs at the first minute and reads the spell lines back", () => {
	const lines = daemon([1, 1]);
	const checks = lines.filter((l) => l.action === "memory-spell-check");
	assert.equal(checks.length, 1);
	assert.equal(checks[0].spells, 0);
	assert.equal(checks[0].ok, true);
});

test("a yellow blip shorter than the hold time is no spell", () => {
	const lines = daemon([1, 2, 2, 1, 1, 1, 1]);
	assert.equal(lines.filter((l) => l.action === "memory-spell").length, 0);
});

test("a spell hot at the first reading of a life is marked open at start", () => {
	const track = spellTracker({ holdChecks: 2 });
	const out = [2, 2, 1, 1].map((p, i) => track(p, T0 + i * 1000));
	assert.deepEqual(out.at(-1), { start: T0, end: T0 + 2000, openAtStart: true });
	assert.equal(spellLine([], out.at(-1)).openAtStart, true);
});

test("freed memory counts the orphan runs ended and the fseventsd restart, not dry runs", () => {
	const lines = [
		{ at: iso(1), action: "end-dead-work", result: "ended orphan", runs: [{ memMb: 100 }, { memMb: 50 }] },
		{ at: iso(2), action: "end-dead-work", result: "dry-run: orphan", runs: [{ memMb: 999 }] },
		{ at: iso(3), action: "fseventsd-restart", result: "restarted", beforeMb: 4000, afterMb: 300 },
		{ at: iso(4), action: "resume", why: "resume-all command", processes: 1 },
		{ at: iso(99), action: "end-leftover-tests", result: "ended", freedMemMb: 777 },
	];
	const l = spellLine(lines, { start: T0, end: T0 + 10_000 });
	assert.equal(l.freedMemMb, 3850);
	assert.equal(l.byHand, 1);
});

test("the check fails on a spell over the limit, a hand step or an unknown start, over the last 7 days only", () => {
	const now = T0 + 8 * 86_400_000;
	const spell = (daysAgo, extra) => ({ at: "", action: "memory-spell", end: new Date(now - daysAgo * 86_400_000).toISOString(), lengthSec: 60, byHand: 0, freedMemMb: 10, ...extra });
	const old = { at: iso(0), action: "start" };
	assert.equal(spellCheck([old, spell(1), spell(2, { lengthSec: SPELL_LIMIT_SEC })], now).ok, true);
	const bad = spellCheck([old, spell(1, { lengthSec: SPELL_LIMIT_SEC + 1 }), spell(2, { byHand: 2 }), spell(3, { openAtStart: true }), spell(8, { lengthSec: 9999 })], now);
	assert.deepEqual(
		{ spells: bad.spells, over: bad.over, byHand: bad.byHand, openAtStart: bad.openAtStart, longestSec: bad.longestSec, freedMemMb: bad.freedMemMb, logFrom: bad.logFrom, ok: bad.ok },
		{ spells: 3, over: 1, byHand: 1, openAtStart: 1, longestSec: SPELL_LIMIT_SEC + 1, freedMemMb: 30, logFrom: iso(0), ok: false },
	);
});

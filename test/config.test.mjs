import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, resolveConfig } from "../src/config.mjs";

test("defaults load with no settings", () => {
	const c = resolveConfig({}, { home: "/h" });
	assert.equal(c.highMark, 90);
	assert.equal(c.lowMark, 70);
	assert.equal(c.holdChecks, 30, "a reading every second, held 30 s");
	assert.equal(c.actSec, 10);
	assert.equal(c.statePath, "/h/.virama/paused.json");
});

test("clearWorktrees is refused as an unknown setting", () => {
	for (const k of ["clearWorktrees", "buildRoot"]) assert.throws(() => resolveConfig({ [k]: true }), /unknown setting/, k);
});

test("the leftover lever and the tool server mark have defaults and checks", () => {
	const c = resolveConfig({}, { home: "/h" });
	assert.deepEqual([c.endLeftoverTests, c.endLeftoverTestsEverySec, c.toolServerCopiesWarn], [true, 300, 6]);
	const set = resolveConfig({ endLeftoverTests: false, endLeftoverTestsEverySec: 60, toolServerCopiesWarn: 2 });
	assert.deepEqual([set.endLeftoverTests, set.endLeftoverTestsEverySec, set.toolServerCopiesWarn], [false, 60, 2]);
	assert.throws(() => resolveConfig({ endLeftoverTests: "yes" }), /endLeftoverTests must be true or false/);
	for (const v of [59, 300.5, "300"]) assert.throws(() => resolveConfig({ endLeftoverTestsEverySec: v }), /60 or more/, String(v));
	for (const v of [1, 6.5, null]) assert.throws(() => resolveConfig({ toolServerCopiesWarn: v }), /2 or more/, String(v));
});

test("marks outside 40 to 95 are refused", () => {
	for (const bad of [{ highMark: 96 }, { highMark: 100 }, { lowMark: 39 }, { lowMark: 10 }, { highMark: 95.5 }]) {
		assert.throws(() => resolveConfig(bad), ConfigError, JSON.stringify(bad));
	}
	assert.equal(resolveConfig({ highMark: 95, lowMark: 40 }).highMark, 95);
});

test("low mark must sit below the high mark", () => {
	assert.throws(() => resolveConfig({ highMark: 80, lowMark: 80 }), /below/);
	assert.throws(() => resolveConfig({ highMark: 60, lowMark: 70 }), /below/);
});

test("unknown settings and bad patterns are refused", () => {
	assert.throws(() => resolveConfig({ highmark: 90 }), /unknown setting/);
	assert.throws(() => resolveConfig({ bulk: ["("] }), /bad pattern/);
	assert.throws(() => resolveConfig({ bulk: [""] }), /empty/);
	assert.throws(() => resolveConfig({ deadWorkCommand: [] }), /deadWorkCommand/);
});

test("the marks still refuse 39 and 96, and a low mark at or above the high mark", () => {
	assert.throws(() => resolveConfig({ lowMark: 39 }), /between 40 and 95/);
	assert.throws(() => resolveConfig({ highMark: 96 }), /between 40 and 95/);
	assert.throws(() => resolveConfig({ highMark: 80, lowMark: 80 }), /below/);
	assert.throws(() => resolveConfig({ highMark: 80, lowMark: 85 }), /below/);
	assert.equal(resolveConfig({ highMark: 60, lowMark: 50 }).highMark, 60, "90 and 70 are only the defaults");
});

test("script settings are null or a non-empty list, and scriptTimeoutSec a whole number", () => {
	for (const k of ["onHot", "onCPUHot", "onRAMHot", "onCold", "onCPUCold", "onRAMCold"]) {
		assert.equal(resolveConfig({})[k], null);
		assert.deepEqual(resolveConfig({ [k]: ["/x/s.sh", "--now"] })[k], ["/x/s.sh", "--now"]);
		for (const bad of [[], "s.sh", [""], [1]]) assert.throws(() => resolveConfig({ [k]: bad }), new RegExp(`${k} must be null`), JSON.stringify(bad));
	}
	assert.equal(resolveConfig({}).scriptTimeoutSec, 60);
	for (const bad of [0, 1.5, "60"]) assert.throws(() => resolveConfig({ scriptTimeoutSec: bad }), /scriptTimeoutSec must be a whole number/);
});

test("a limit below the log mark is refused", () => {
	const c = resolveConfig({});
	assert.deepEqual([c.fseventsdRestart, c.fseventsdRestartMb, c.fseventsdLogMb, c.fseventsdRestartMinGapSec], [true, 500, 100, 3600]);
	assert.throws(() => resolveConfig({ fseventsdRestartMb: 99 }), /fseventsdRestartMb must not be below fseventsdLogMb/);
	assert.throws(() => resolveConfig({ fseventsdRestartMb: 200, fseventsdLogMb: 300 }), /must not be below/);
	assert.equal(resolveConfig({ fseventsdRestartMb: 100 }).fseventsdRestartMb, 100);
	for (const k of ["fseventsdRestartMb", "fseventsdLogMb", "fseventsdRestartMinGapSec"]) assert.throws(() => resolveConfig({ [k]: 0.5 }), new RegExp(`${k} must be a whole number`));
	assert.throws(() => resolveConfig({ fseventsdRestart: "yes" }), /fseventsdRestart must be true or false/);
});

test("every key of DEFAULTS is named in the README", async () => {
	const { readFileSync } = await import("node:fs");
	const { DEFAULTS } = await import("../src/config.mjs");
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const missing = Object.keys(DEFAULTS).filter((k) => !readme.includes(`| \`${k}\` |`));
	assert.deepEqual(missing, []);
});

test("built-in protections cannot be removed by config", () => {
	const c = resolveConfig({ neverTouch: [] });
	assert.ok(c.neverTouchRe.some((re) => re.test("/System/Library/CoreServices/x")));
	assert.ok(c.neverTouchRe.some((re) => re.test("/opt/homebrew/bin/limactl hostagent")));
});

test("program: patterns match the program and first argument only", async () => {
	const { findRuns, parsePs } = await import("../src/proc.mjs");
	const c = resolveConfig({ bulk: ["^node --test"], neverTouch: ["program:helper"] });
	const T = "Wed Nov 25 21:00:00 2026";
	const procs = parsePs(`10 1 S 1.0 ${T} node --test --test-coverage-include=x/helper/y\n20 1 S 1.0 ${T} node --test a\n21 20 S 1.0 ${T} /bin/helper run x`);
	const runs = Object.fromEntries(findRuns(procs, c, -1).map((r) => [r.rootPid, r]));
	assert.equal(runs[10].neverTouch, false, "a path inside the arguments does not count");
	assert.equal(runs[20].neverTouch, true, "the helper program itself does");
	assert.throws(() => resolveConfig({ neverTouch: ["program:"] }), /empty/);
});

test("kindCaps must name bulk patterns with whole-number caps of 1 or more", () => {
	assert.deepEqual(resolveConfig({}).kindCaps, {});
	const bulk = ["^node --test"];
	assert.equal(resolveConfig({ bulk, kindCaps: { "^node --test": 2 } }).kindCaps["^node --test"], 2);
	assert.throws(() => resolveConfig({ bulk, kindCaps: { "^vitest": 1 } }), /not in the bulk list/);
	for (const cap of [0, -1, 1.5, "1", null]) {
		assert.throws(() => resolveConfig({ bulk, kindCaps: { "^node --test": cap } }), /whole number/, String(cap));
	}
	for (const bad of [[], null, "x", 3]) assert.throws(() => resolveConfig({ bulk, kindCaps: bad }), /kindCaps must be an object/);
});

test("a run's kind is the first bulk pattern its root matches, program: patterns included", async () => {
	const { findRuns, parsePs } = await import("../src/proc.mjs");
	const c = resolveConfig({ bulk: ["program:plugin-run", "^node"] });
	const T = "Wed Nov 25 21:00:00 2026";
	const procs = parsePs(`10 1 S 1.0 ${T} node /a/plugin-run.mjs\n20 1 S 1.0 ${T} node b.mjs --x=plugin-run`);
	const kinds = Object.fromEntries(findRuns(procs, c, -1).map((r) => [r.rootPid, r.kind]));
	assert.equal(kinds[10], "program:plugin-run");
	assert.equal(kinds[20], "^node", "a match in the later arguments does not count");
});

test("install-agent puts virama on the PATH", async () => {
	const { mkdtempSync, readlinkSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { linkCommand } = await import("../src/agent.mjs");
	const home = mkdtempSync(join(tmpdir(), "virama-home-"));
	const r = linkCommand({ home, script: "/x/bin/virama.mjs", pathEnv: `/usr/bin:${home}/.local/bin` });
	assert.equal(readlinkSync(r.link), "/x/bin/virama.mjs");
	assert.equal(r.onPath, true);
	assert.equal(linkCommand({ home, script: "/y/virama.mjs", pathEnv: "/usr/bin" }).onPath, false, "a second run replaces the link");
	assert.equal(readlinkSync(r.link), "/y/virama.mjs");
});

test("the virama command starts and prints its usage", async () => {
	const { spawnSync } = await import("node:child_process");
	const r = spawnSync(process.execPath, [new URL("../bin/virama.mjs", import.meta.url).pathname], { encoding: "utf8" });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout + r.stderr, /usage: virama/);
});

test("one Virama at a time, and the pause record lock serialises writers", async () => {
	const { mkdtempSync, writeFileSync, existsSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { takeInstanceLock, updateRecord, readRecord } = await import("../src/record.mjs");
	const dir = mkdtempSync(join(tmpdir(), "virama-lock-"));
	const pidFile = join(dir, "virama.pid");
	// The holder is named by its number and its start time together.
	const holderStart = (p) => ({ 111: "Mon Dec  7 08:00:00 2026", 222: "Mon Dec  7 08:30:00 2026" })[p] ?? null;
	const release = takeInstanceLock(pidFile, 111, () => false, holderStart);
	assert.ok(release);
	assert.equal(takeInstanceLock(pidFile, 222, () => true, holderStart), null, "a live holder keeps it");
	assert.ok(takeInstanceLock(pidFile, 222, () => false, holderStart), "a dead holder's lock is taken over");
	// A reused number: a live process has the saved number but started at another time.
	const starts = { 333: "Mon Dec  7 10:00:00 2026", 444: "Mon Dec  7 11:00:00 2026" };
	const startOf = (p) => starts[p] ?? null;
	assert.ok(takeInstanceLock(pidFile, 333, () => false, startOf));
	assert.equal(takeInstanceLock(pidFile, 444, () => true, startOf), null, "the same holder keeps it");
	starts[333] = "Mon Dec  7 12:00:00 2026"; // number 333 now belongs to another program
	assert.ok(takeInstanceLock(pidFile, 444, () => true, startOf), "a reused number does not keep Virama down");
	const rec = join(dir, "paused.json");
	updateRecord(rec, (r) => ({ runs: [...r.runs, { id: "a" }] }));
	updateRecord(rec, (r) => ({ runs: [...r.runs, { id: "b" }] }));
	assert.deepEqual(readRecord(rec).runs.map((e) => e.id), ["a", "b"]);
	assert.ok(!existsSync(`${rec}.lock`), "the lock is released");
	writeFileSync(pidFile, "1\n");
});

test("the log reader reads the rotated file first and skips broken lines; files are written whole", async () => {
	const { mkdtempSync, writeFileSync, readdirSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { readJson, readLog, writeAtomic } = await import("../src/record.mjs");
	const dir = mkdtempSync(join(tmpdir(), "virama-log-"));
	const log = join(dir, "log.jsonl");
	assert.deepEqual(readLog(log), [], "no log is no lines");
	writeFileSync(`${log}.1`, '{"at":"1"}\nnot json\n');
	writeFileSync(log, '\n{"at":"2"}\n{"at":');
	assert.deepEqual(readLog(log).map((l) => l.at), ["1", "2"]);
	writeAtomic(join(dir, "sub", "x.json"), '{"a":1}\n');
	assert.deepEqual(readJson(join(dir, "sub", "x.json")), { a: 1 });
	assert.deepEqual(readdirSync(join(dir, "sub")), ["x.json"], "no temp file is left");
	assert.equal(readJson(join(dir, "missing.json")), null);
});

test("the running Virama is named by its number and start time together: a lock without a start time is taken over", async () => {
	const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { takeInstanceLock } = await import("../src/record.mjs");
	const dir = mkdtempSync(join(tmpdir(), "virama-lock-"));
	const pidFile = join(dir, "virama.pid");
	const startOf = (p) => ({ 555: "Mon Dec  7 09:00:00 2026", 666: "Mon Dec  7 10:00:00 2026" })[p] ?? null;
	// After a crash, the old file holds only a number, and that number now belongs to another program.
	writeFileSync(pidFile, "555\n");
	assert.ok(takeInstanceLock(pidFile, 666, () => true, startOf), "a number alone names no live Virama");
	assert.equal(readFileSync(pidFile, "utf8"), "666 Mon Dec  7 10:00:00 2026\n");
	// A holder whose start time cannot be read now is not proven to be the Virama that wrote the file.
	writeFileSync(pidFile, "555 Mon Dec  7 08:00:00 2026\n");
	assert.ok(takeInstanceLock(pidFile, 666, () => true, () => null));
});

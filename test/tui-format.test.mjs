import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { resolveConfig } from "../src/config.mjs";
import { liveMaxAgeMs } from "../src/record.mjs";
import { bar, createFormatter, diskBar, diskColor, formatBytes, since, updateNotice } from "../src/tui/format.mjs";

const L = (at, o) => ({ at: `2026-11-26T05:${at}Z`, ...o });

test("ended idle tool servers read plainly, with the memory freed", () => {
	const format = createFormatter({ tz: "UTC" });
	const text = (fields) => format(L("10:00.000", { action: "end-idle-tool-servers", ...fields })).map((l) => l.text);
	assert.deepEqual(text({ result: "ended", processes: 3, freedMemMb: 90, runs: [{}, {}] }), ["ended 2 idle tool servers (3 processes) · freed 90 MB of memory"]);
	assert.deepEqual(text({ result: "dry-run", runs: [{}] }), ["idle tool servers: dry-run"]);
});

test("the leftover lever, fseventsd and the tool servers read plainly, and CLEAR counts what the lever ended", () => {
	const f = createFormatter({ tz: "UTC" });
	const group = { program: "node quiet.mjs", copies: 7, memMb: 700, neverConnected: 6 };
	const out = [
		L("22:45.000", { action: "verdict", verdict: "hot", cpu: 20, pressure: 2, cause: "memory" }),
		L("22:45.100", { action: "hot-report", fseventsdMb: 3500, toolServers: [group] }),
		L("22:56.000", { action: "end-leftover-tests", result: "ended", processes: 3, freedMemMb: 300, runs: [{ run: "node", processes: 3 }] }),
		L("27:58.000", { action: "end-leftover-tests", result: "none found" }),
		L("27:59.000", { action: "end-leftover-tests", result: "skipped: cannot read who owns each process" }),
		L("28:00.000", { action: "tool-servers", warnAt: 6, groups: [{ ...group, memMb: null, neverConnected: null }] }),
		L("28:01.000", { action: "tool-servers", warnAt: 6, groups: [] }),
		L("29:00.000", { action: "verdict", verdict: "cool", cpu: 40, pressure: 1 }),
	].flatMap(f).map((r) => r.text);
	assert.deepEqual(out.slice(1, 8), [
		"fseventsd holds 3500 MB",
		"tool server node quiet.mjs: 7 copies · 700 MB · 6 never connected",
		"memory  ended 1 leftover test run (3 processes) · freed 300 MB of memory",
		"memory  no leftover test runs",
		"memory  leftover test runs: skipped: cannot read who owns each process",
		"tool server node quiet.mjs: 7 copies · ? MB · ? never connected",
		"no tool server in 6 or more copies",
	]);
	assert.match(out.at(-1), /3 ended/);
	assert.deepEqual(f(L("30:00.000", { action: "hot-report" })), [], "older log lines have neither");
});

test("an episode prints HOT, its steps, COOL, and one CLEAR that sums the resumes", () => {
	const f = createFormatter({ tz: "UTC" });
	const log = [
		L("24:12.000", { action: "verdict", verdict: "hot", cpu: 100, pressure: 1, cause: "cpu" }),
		L("24:14.000", { action: "end-dead-work", result: "no orphaned bulk runs" }),
		L("24:34.000", { action: "lower-bulk", result: "lowered", run: "node", processes: 6 }),
		L("24:42.000", { action: "pause-bulk", result: "paused", run: "node", processes: 6 }),
		L("25:42.000", { action: "verdict", verdict: "cool", cpu: 52, pressure: 1 }),
		L("25:42.100", { action: "resume", why: "cool", run: "node", processes: 6, pausedSince: "2026-11-26T05:24:42.000Z", memMbAtPause: 400, memMbAtResume: 120 }),
	];
	const out = log.flatMap(f);
	const kinds = out.map((r) => r.kind);
	assert.deepEqual(kinds, ["hot", "step", "step", "pause", "cool", "clear"], "resumes fold into CLEAR");
	assert.match(out[0].text, /CPU 100% for 30 s · memory green/);
	assert.match(out[4].text, /· resuming one at a time$/);
	assert.match(out[5].text, /^1 min 30 s · 6 lowered · 1 paused · 1 resumed$/);
	assert.equal(out[0].time, "5:24:12 AM");
});

test("a run gone at resume counts as lost in CLEAR; outside an incident it prints GONE", () => {
	const f = createFormatter({ tz: "UTC" });
	const out = [
		L("00:00.000", { action: "verdict", verdict: "hot", cpu: 99, pressure: 1, cause: "cpu" }),
		L("00:10.000", { action: "pause-bulk", result: "paused", run: "claude", processes: 6 }),
		L("05:00.000", { action: "verdict", verdict: "cool", cpu: 40, pressure: 1 }),
		L("05:00.100", { action: "resume", run: "claude", processes: 0, pausedSince: "2026-11-26T05:00:10.000Z" }),
	].flatMap(f);
	assert.match(out.at(-1).text, /1 paused · 0 resumed · 1 lost \(session ended while paused\)/);
	const alone = createFormatter({ tz: "UTC" })(L("06:00.000", { action: "resume", run: "claude", processes: 0, pausedSince: "2026-11-26T05:00:10.000Z" }));
	assert.ok(alone.some((r) => r.kind === "gone" && /GONE · paused 5 min 50 s/.test(r.text)));
});

test("memory episodes and app quits read plainly", () => {
	const f = createFormatter({ tz: "UTC" });
	const out = [
		L("22:45.000", { action: "verdict", verdict: "hot", cpu: 73, pressure: 2, cause: "memory" }),
		L("22:55.000", { action: "quit-apps", app: "Slack", result: "asked to quit" }),
		L("25:35.000", { action: "verdict", verdict: "cool", cpu: 40, pressure: 1 }),
	].flatMap(f);
	assert.match(out[0].text, /^memory yellow · CPU 73%$/);
	assert.equal(out[1].text, "step 2  quit Slack");
	assert.match(out.at(-1).text, /^2 min 50 s · 1 apps quit$/);
});

test("bar and since", () => {
	assert.equal(bar(50, 10, 90), "█████░░░░┊");
	assert.equal(bar(100, 10, 90, 70), "███████╏█╏");
	assert.equal(bar(20, 10, 90, 70), "██░░░░░┊░┊");
	assert.equal(since(42_000), "42 s");
	assert.equal(since(120_000), "2 min");
});

test("history prints grouped incidents without colour when asked", async () => {
	const { historyLines } = await import("../src/tui/history.mjs");
	const out = historyLines(
		[
			{ at: "2026-11-26T05:00:00.000Z", action: "start", highMark: 90, lowMark: 70 },
			{ at: "2026-11-26T05:01:00.000Z", action: "verdict", verdict: "hot", cpu: 99, pressure: 1, cause: "cpu" },
			{ at: "2026-11-26T05:01:10.000Z", action: "lower-bulk", result: "lowered", run: "node", processes: 4 },
			{ at: "2026-11-26T05:02:00.000Z", action: "verdict", verdict: "cool", cpu: 40, pressure: 1 },
		],
		{ color: false, tz: "UTC" },
	);
	assert.equal(out[0], "┌ 5:01:00 AM  ▲ HOT   CPU 99% for 30 s · memory green");
	assert.ok(out.at(-1).startsWith("└ 5:02:00 AM  ✓ CLEAR 1 min"));
	assert.ok(!out.some((l) => /started/.test(l)), "no start lines");
});

test("a restart's first reading closes an open incident as cut short, not as COOL", () => {
	const f = createFormatter({ tz: "UTC" });
	const out = [
		{ at: "2026-11-26T08:07:07.000Z", action: "verdict", verdict: "hot", cpu: 100, pressure: 1, cause: "cpu" },
		{ at: "2026-11-26T08:07:25.000Z", action: "verdict", verdict: "cool", cpu: 89, pressure: 1, initial: true },
	].flatMap(f);
	assert.ok(!out.some((r) => r.kind === "cool"));
	assert.match(out.at(-1).text, /cut short by a restart/);
});

test("a run held by the per-kind limit waits its turn and is not counted in an incident", () => {
	const f = createFormatter({ tz: "UTC" });
	const out = [
		L("00:00.000", { action: "verdict", verdict: "hot", cpu: 99, pressure: 1, cause: "cpu" }),
		L("00:05.000", { action: "cap-pause", run: "python", processes: 2, cap: 1, result: "paused" }),
		L("00:30.000", { action: "verdict", verdict: "cool", cpu: 40, pressure: 1 }),
		L("01:05.000", { action: "resume", why: "cap", run: "python", processes: 2, pausedSince: "2026-11-26T05:00:05.000Z" }),
	].flatMap(f);
	assert.match(out[1].text, /^python \(2\) waits its turn · 1 at a time$/);
	assert.ok(out.some((r) => r.kind === "clear" && /nothing to do/.test(r.text)), "the incident closes without waiting on the held run");
	assert.match(out.at(-1).text, /^python \(2\) took its turn · waited 1 min$/);
});

test("a new HOT closes an incident still resuming, and resumes of held runs never count", () => {
	const f = createFormatter({ tz: "UTC" });
	const out = [
		L("00:00.000", { action: "verdict", verdict: "hot", cpu: 99, pressure: 1, cause: "cpu", holdSec: 20 }),
		L("00:10.000", { action: "pause-bulk", result: "paused", run: "a", processes: 2 }),
		L("00:20.000", { action: "pause-bulk", result: "paused", run: "b", processes: 2 }),
		L("01:00.000", { action: "verdict", verdict: "cool", cpu: 40, pressure: 1 }),
		L("01:10.000", { action: "resume", why: "cool", run: "a", processes: 2 }),
		L("01:15.000", { action: "resume", why: "stop: SIGTERM", run: "py", processes: 1, kind: "k", pausedSince: "2026-11-26T05:00:30.000Z" }),
		L("01:20.000", { action: "verdict", verdict: "hot", cpu: 99, pressure: 1, cause: "cpu" }),
	].flatMap(f);
	assert.match(out[0].text, /for 20 s/);
	const clear = out.find((r) => r.kind === "clear");
	assert.match(clear.text, /2 paused · 1 resumed · hot again before every run came back/);
	assert.ok(out.some((r) => /py \(1\) took its turn/.test(r.text)), "a held run's resume is its own line");
	assert.equal(out.at(-1).kind, "hot");
});

test("a pause by hand says so", () => {
	const out = createFormatter({ tz: "UTC" })(L("00:00.000", { action: "pause-bulk", cause: "by hand", result: "paused", run: "a", processes: 2 }));
	assert.match(out[0].text, /^by hand paused a \(2\)$/);
});

test("the Disk row shows both marks and the right colour", () => {
	const d = { freePct: 15, freeBytes: 2 ** 30, lowPct: 20, criticalPct: 10 };
	assert.equal(diskBar(d, 20), bar(15, 20, 20, 10));
	assert.equal(diskBar(d, 20), "██╏░┊░░░░░░░░░░░░░░░", "3 filled: the critical tick over the fill, the low tick on the empty part");
	assert.equal(diskBar({ ...d, criticalPct: null }, 20), bar(15, 20, 20, null));
	assert.equal(diskBar({ ...d, lowPct: null, criticalPct: null }, 20), bar(15, 20, 101, null), "no marks, no tick");
	assert.equal(diskColor({ ...d, freePct: 20 }), "green", "at the low mark is fine");
	assert.equal(diskColor({ ...d, freePct: 19.9 }), "yellow");
	assert.equal(diskColor({ ...d, freePct: 10 }), "yellow", "at the critical mark is still low");
	assert.equal(diskColor({ ...d, freePct: 9.9 }), "red");
	assert.equal(diskColor({ freePct: 50, lowPct: null, criticalPct: null }), "green");
	assert.equal(diskColor(d, true), "gray", "gray when Virama is down");
	assert.equal(formatBytes(1.2 * 2 ** 30), "1.2 GB");
	assert.equal(formatBytes(340 * 2 ** 20), "340 MB");
});

test("a cleanup that starts after the screen opens shows on the Disk row", async () => {
	const home = seed({ live: { disk: { freePct: 15, freeBytes: 60 * 2 ** 30, lowPct: 20, criticalPct: 10 } } });
	const startCleanup = () => {
		writeFileSync(join(home, ".virama", "live.json"), JSON.stringify({ ...BASE, at: iso(), disk: { freePct: 15, freeBytes: 60 * 2 ** 30, lowPct: 20, criticalPct: 10 } }));
		writeFileSync(join(home, ".trash-panda", "live.json"), JSON.stringify({ run: { by: "virama", startedAt: iso(), freedBytes: 2 ** 30 }, last: null }));
	};
	try {
		const shown = /cleanup running · 1\.0 GB freed/;
		const f = await frame(home, 120, 24, { during: startCleanup, until: shown });
		assert.match(f, shown, "read on a later once-a-second tick");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("no disk data gives no row", async () => {
	const home = seed({ live: { cpu: 10 } });
	try {
		const f = await frame(home, 100);
		assert.ok(!/Disk/.test(f), "no Disk row without live.disk");
		assert.match(f, /Memory/);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a cleanup shows its reason and freed space", () => {
	const at = "2026-11-26T05:00:00.000Z";
	const run = (o, tp) => createFormatter({ tz: "UTC", trashPanda: tp })({ at, action: "trash-panda", ...o });
	const lowDisk = run({ reason: "low-disk", result: "started" });
	assert.equal(lowDisk[0].kind, "step");
	assert.equal(lowDisk[0].text, "cleanup started · low disk");
	assert.equal(run({ reason: "schedule", result: "started" })[0].text, "cleanup started · schedule");
	assert.equal(run({ reason: "memory-hot", result: "started", only: "worktrees" })[0].text, "cleanup started · memory hot · worktrees only");
	const again = run({ reason: "schedule", result: "already-running" })[0];
	assert.equal(again.text, "cleanup already running · schedule");
	assert.equal(again.dim, true);
	const failed = run({ reason: "low-disk", result: "failed", exitCode: 3 })[0];
	assert.equal(failed.kind, "alert");
	assert.equal(failed.text, "cleanup failed to start · low disk · exit 3");
	assert.equal(run({ reason: "low-disk", result: "failed" })[0].text, "cleanup failed to start · low disk");
	const dry = run({ reason: "low-disk", result: "dry-run" })[0];
	assert.equal(dry.text, "cleanup (dry run) · low disk");
	assert.equal(dry.dim, true);
	const done = { last: { by: "virama", startedAt: "2026-11-26T05:00:10.000Z", freedBytes: 1.2 * 2 ** 30 }, run: null };
	assert.equal(run({ reason: "low-disk", result: "started" }, () => done)[0].text, "cleanup started · low disk · freed 1.2 GB");
	const old = { last: { by: "virama", startedAt: "2026-11-26T04:58:00.000Z", freedBytes: 5 }, run: null };
	assert.equal(run({ reason: "low-disk", result: "started" }, () => old)[0].text, "cleanup started · low disk", "an older run is not this one");
	const byHand = { last: { by: "hand", startedAt: at, freedBytes: 5 }, run: null };
	assert.equal(run({ reason: "low-disk", result: "started" }, () => byHand)[0].text, "cleanup started · low disk");
	const going = { last: null, run: { by: "virama", startedAt: at, freedBytes: 340 * 2 ** 20 } };
	assert.equal(run({ reason: "low-disk", result: "started" }, () => going)[0].text, "cleanup started · low disk · running · 340 MB freed so far");
	assert.equal(run({ reason: "low-disk", result: "started" }, () => null)[0].text, "cleanup started · low disk");
	assert.equal(run({ reason: "low-disk", result: "started" }, () => { throw new Error("x"); })[0].text, "cleanup started · low disk");
	assert.equal(run({ reason: "low-disk", result: "already-running" }, () => done)[0].text, "cleanup already running · low disk", "only started lines get a size");
});

test("a hot line names fseventsd", () => {
	const f = createFormatter({ tz: "UTC" });
	const rep = (o) => f(L("00:00.000", { action: "hot-report", bulkRuns: 2, topPrograms: [], topMemory: [], ...o }));
	const out = rep({ fseventsdMb: 340 });
	assert.deepEqual(out.map((r) => [r.kind, r.text]), [["info", "fseventsd holds 340 MB"]]);
	assert.deepEqual(rep({}), []);
	assert.deepEqual(rep({ fseventsdMb: null }), []);
});

test("an equal, missing or unreadable update file shows no notice", () => {
	const u = (o) => ({ current: "0.4.0", latest: "0.5.0", lastResult: "none", ...o });
	assert.deepEqual(updateNotice(u()), { text: "update ready: 0.4.0 → 0.5.0 · run virama update", failed: null });
	assert.equal(updateNotice(u({ latest: "0.4.0" })), null, "equal");
	assert.equal(updateNotice(u({ latest: "0.3.9" })), null, "older");
	assert.equal(updateNotice(u({ latest: "0.10.0", current: "0.9.0" })).text.includes("0.10.0"), true, "numeric, not text, order");
	assert.equal(updateNotice(u({ latest: "0.5.0-beta.1" })), null, "prerelease");
	assert.equal(updateNotice(u({ latest: "soon" })), null, "unparsable");
	assert.equal(updateNotice(null), null, "missing");
	assert.equal(updateNotice("junk"), null, "unreadable");
	assert.equal(updateNotice({}), null);
	const failed = updateNotice(u({ lastResult: "failed", lastAt: "2026-11-26T05:00:00.000Z" }));
	assert.equal(failed.text, "update ready: 0.4.0 → 0.5.0 · run virama update");
	assert.equal(updateNotice(u(), { npm: true }).text, "update ready: 0.4.0 → 0.5.0 · run npm install --global virama@latest, then restart the job", "a global npm install names npm");
	assert.match(failed.failed, /^ · last update failed \d+:\d\d:\d\d [AP]M$/);
});

// A fake terminal of fixed size: ink writes each whole frame to it (debug mode).
function fakeStdout(columns, rows) {
	const s = new EventEmitter();
	Object.assign(s, { columns, rows, isTTY: false, frames: [], write(f) { this.frames.push(f); return true; } });
	return s;
}

const iso = (ago = 0) => new Date(Date.now() - ago).toISOString();
const GB = 2 ** 30;
const BASE = { cpu: 40, pressure: 1, verdict: "cool", hotForSec: 0, coolForSec: 0, holdSec: 30, highMark: 90, lowMark: 70, load: 3.2, cores: 10, mem: { usedPct: 62, usedGb: 19.8, totalGb: 32 }, swap: 3 };

// Writes the files a state needs into a temp home; returns the home.
function seed({ live, ago = 0, paused, tp, update } = {}) {
	const home = mkdtempSync(join(tmpdir(), "virama-tui-"));
	mkdirSync(join(home, ".virama"), { recursive: true });
	mkdirSync(join(home, ".trash-panda"), { recursive: true });
	if (live) writeFileSync(join(home, ".virama", "live.json"), JSON.stringify({ ...BASE, at: iso(ago), ...live }));
	if (paused) writeFileSync(join(home, ".virama", "paused.json"), JSON.stringify({ runs: paused }));
	if (tp) writeFileSync(join(home, ".trash-panda", "live.json"), JSON.stringify(tp));
	if (update) writeFileSync(join(home, ".virama", "update.json"), JSON.stringify(update));
	return home;
}

// `during` runs once the screen is up; with `until`, the frame is taken once it matches (or after 10 s), so a once-a-second read has happened.
async function frame(home, columns, rows = 24, { during = () => {}, until = null, settings = {} } = {}) {
	const [{ render }, { App }] = await Promise.all([import("ink"), import("../src/tui/watch.mjs")]);
	const cfg = resolveConfig(settings, { home });
	const stdout = fakeStdout(columns, rows);
	const stdin = Object.assign(new EventEmitter(), { isTTY: false, setEncoding() {}, setRawMode() {}, resume() {}, pause() {}, ref() {}, unref() {} });
	const app = render(React.createElement(App, { cfg, logPath: cfg.logPath, replayFrom: iso(3600_000) }), { stdout, stdin, debug: true, patchConsole: false });
	during();
	await new Promise((r) => setTimeout(r, 150));
	for (let i = 0; until && i < 100 && !until.test((stdout.frames.at(-1) ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")); i++) await new Promise((r) => setTimeout(r, 100));
	const last = stdout.frames.at(-1) ?? ""; // taken before unmount, which writes a final clear
	app.unmount();
	app.cleanup?.();
	return last.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

test("the Held box counts only hidden runs in its more line, and recent actions take only free rows", async () => {
	const runs = ["eslint", "tsc", "swift build", "jest", "claude plugin test", "vitest"].map((label, i) => ({ id: `r${i}`, label, procs: [{ pid: 1, startKey: "k" }], pausedAt: iso(60_000), cpuAtPause: 90, memMbAtPause: 400 }));
	const log = [
		{ at: iso(90_000), action: "verdict", verdict: "hot", cpu: 99, pressure: 1, cause: "cpu" },
		...["a", "b", "c", "d"].map((run) => ({ at: iso(80_000), action: "lower-bulk", result: "lowered", run: `lowered-${run}`, processes: 2 })),
	];
	// 26 terminal rows leave the Held box 4 lines under its header.
	const held = async (paused) => {
		const home = seed({ live: { verdict: "hot", cpu: 99 }, paused });
		writeFileSync(resolveConfig({}, { home }).logPath, log.map((l) => JSON.stringify(l)).join("\n"));
		try {
			const f = await frame(home, 120, 26, { until: /Held now +\d+ paused/ });
			return f.slice(f.indexOf("Held now"));
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	};
	const full = await held(runs);
	assert.match(full, /Held now +6 paused/);
	assert.equal(full.match(/⏸ (eslint|tsc|swift build|jest|claude plugin test|vitest) /g)?.length, 3, full);
	assert.match(full, /\+3 more/);
	assert.ok(!/↓ lowered/.test(full), "no action row while runs are hidden");
	const roomy = await held(runs.slice(0, 2));
	assert.equal(roomy.match(/↓ lowered lowered-/g)?.length, 2, roomy);
	assert.ok(!/more/.test(roomy), "hidden actions are not counted");
});

test("each state fits 80 and 120 columns", async () => {
	const update = { checkedAt: iso(), current: "0.4.0", latest: "0.5.0", lastResult: "failed", lastAt: iso(), lastFrom: "0.3.0", lastTo: "0.5.0", lastError: "x" };
	const disk = (freePct, o = {}) => ({ freePct, freeBytes: freePct * 4 * GB, lowPct: 20, criticalPct: 10, ...o });
	const run = (id, label) => ({ id, label, procs: [{ pid: 1, startKey: "k" }], pausedAt: iso(120_000), cpuAtPause: 88, memMbAtPause: 1400 });
	const states = {
		cool: { live: { disk: disk(60) }, update },
		hot: { live: { verdict: "hot", cpu: 99, hotForSec: 40, coolForSec: 0, disk: disk(60) }, update },
		held: { live: { verdict: "hot", cpu: 95, disk: disk(60) }, paused: [run("a", "claude"), run("b", "node server")], update },
		"low disk": { live: { disk: disk(15) }, update },
		"critical disk": { live: { disk: disk(5) }, update },
		"cleanup running": { live: { disk: disk(5) }, tp: { run: { by: "virama", only: null, startedAt: iso(), item: "caches", freedBytes: 1.2 * GB }, last: null }, update },
		"old data": { live: { disk: disk(15) }, ago: 60_000, update },
		"not running": { update },
	};
	for (const [name, s] of Object.entries(states)) {
		for (const columns of [80, 120]) {
			const home = seed(s);
			try {
				const f = await frame(home, columns);
				const long = f.split("\n").filter((l) => [...l].length > columns);
				assert.deepEqual(long, [], `${name} at ${columns}`);
				assert.ok(f.includes("virama"), `${name} drew a frame`);
				if (s.live?.disk && !s.ago) assert.match(f, /Disk/);
				if (name === "cleanup running") assert.match(f, /cleanup running/);
				assert.match(f, /update ready/);
			} finally {
				rmSync(home, { recursive: true, force: true });
			}
		}
	}
});

test("the Held box counts what the memory levers ended, as the feed and the report do", async () => {
	const log = [
		{ at: iso(90_000), action: "verdict", verdict: "hot", cpu: 20, pressure: 4, cause: "memory" },
		{ at: iso(80_000), action: "end-leftover-tests", result: "ended", processes: 3, freedMemMb: 300, runs: [{ run: "node --test", processes: 3, memMb: 300 }] },
		{ at: iso(70_000), action: "end-idle-tool-servers", result: "ended", processes: 2, freedMemMb: 80, runs: [{ run: "node quiet.mjs", processes: 2, memMb: 80 }] },
		{ at: iso(60_000), action: "quit-apps", result: "quit", quit: ["Slack", "Figma"], listed: 2, kept: [], failed: [] },
		{ at: iso(50_000), action: "quit-apps", result: "failed", quit: [], kept: [], failed: ["Figma"], exitCode: 1 },
	];
	const home = seed({ live: { verdict: "hot", cpu: 20, pressure: 4 } });
	writeFileSync(resolveConfig({}, { home }).logPath, log.map((l) => JSON.stringify(l)).join("\n"));
	try {
		const f = await frame(home, 120, 30, { until: /this incident/ });
		const held = f.slice(f.indexOf("Held now"));
		assert.match(held, /this incident: 5 ended · 1 quit/, held);
		assert.match(held, /✗ ended node --test \(3\)/, held);
		assert.match(held, /✗ ended node quiet\.mjs \(2\)/, held);
		assert.ok(!/quit Figma/.test(held), "an app that refused the quit is not listed");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the feed's CLEAR line leaves out an app that refused the quit", () => {
	const f = createFormatter({ tz: "UTC" });
	const out = [
		L("40:00.000", { action: "verdict", verdict: "hot", cpu: 40, pressure: 4, cause: "memory" }),
		L("40:01.000", { action: "quit-apps", result: "quit", quit: ["Slack", "Figma"], listed: 2, kept: [], failed: [] }),
		L("40:02.000", { action: "quit-apps", result: "failed", quit: [], kept: [], failed: ["Figma"], exitCode: 1 }),
		L("41:00.000", { action: "verdict", verdict: "cool", cpu: 30, pressure: 1 }),
	].flatMap(f);
	assert.match(out.at(-1).text, /^1 min · 1 apps quit$/);
});

test("watch --history replays the rotated log first when the window reaches past a rotation", async () => {
	const home = seed({ live: {} });
	const { logPath } = resolveConfig({}, { home });
	writeFileSync(`${logPath}.1`, [{ at: iso(1800_000), action: "verdict", verdict: "hot", cpu: 99, pressure: 1, cause: "cpu" }, { at: iso(1790_000), action: "lower-bulk", result: "lowered", run: "before-rotation", processes: 4 }].map((l) => JSON.stringify(l)).join("\n"));
	writeFileSync(logPath, `${JSON.stringify({ at: iso(1000_000), action: "verdict", verdict: "cool", cpu: 40, pressure: 1 })}\n`);
	try {
		const f = await frame(home, 120, 24, { until: /COOL/ });
		assert.match(f, /lowered before-rotation \(4\)/, f);
		assert.match(f, /COOL/);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("watch works its staleness limit out from intervalSec, as status does", async () => {
	assert.equal(liveMaxAgeMs(1), 60_000);
	assert.equal(liveMaxAgeMs(30), 90_000);
	// Readings every 10 s: a live file 25 s old is between writes, not a stopped Virama.
	const home = seed({ live: {}, ago: 25_000 });
	try {
		const f = await frame(home, 120, 24, { settings: { intervalSec: 10, holdSec: 30, actSec: 10 }, until: /cool|not running/ });
		assert.ok(!/not running/.test(f), f);
		assert.match(f, /CPU .* cool/);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

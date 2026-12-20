import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.mjs";
import { createDaemon } from "../src/daemon.mjs";
import { memoryReading, readTop } from "../src/memreader.mjs";
import { parsePs } from "../src/proc.mjs";
import { connected, parseLsof, readOpenFiles, toolServerReport, toolServers } from "../src/toolservers.mjs";

const OLD = "Wed Nov 25 21:00:00 2026";
const YOUNG = "Wed Nov 25 21:02:30 2026";
const NOW = Date.parse("Wed Nov 25 21:03:00 2026");

// pid, parent, start, command
const table = (rows) => parsePs(rows.map(([pid, ppid, start, cmd]) => `${pid} ${ppid} S 1.0 1024 ${start} ${cmd}`).join("\n"));
const world = () => [
	[100, 1, OLD, "/opt/homebrew/bin/claude --resume"],
	[110, 1, OLD, "node /usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude"],
	...[201, 202, 203, 204].map((pid) => [pid, 100, OLD, "node /srv/quiet-server.mjs"]),
	[205, 110, OLD, "node /srv/quiet-server.mjs"],
	[206, 110, OLD, "node /srv/quiet-server.mjs"], // talks to a process outside its session
	[207, 110, OLD, "node /srv/quiet-server.mjs"], // holds a network connection
	[208, 110, YOUNG, "node /srv/quiet-server.mjs"], // too young to judge
	// npx, through a shell, under a session
	[300, 100, OLD, "npm exec quiet-server"],
	[301, 300, OLD, "sh -c quiet-server"],
	[302, 301, OLD, "node /srv/quiet-server.mjs"],
	// a tool call: a shell straight under a session, and what it runs
	[400, 100, OLD, "/bin/zsh -c sleep 100"],
	[401, 400, OLD, "sleep 100"],
	// not under a session at all
	[500, 1, OLD, "node /srv/quiet-server.mjs"],
	// five copies of another server: below the mark
	...[601, 602, 603, 604, 605].map((pid) => [pid, 100, OLD, "uvx other-server"]),
];

/** `lsof -F pftdn` text: each copy's stdio is a local socket to its session; each holds an inner pipe of its own. */
function lsofText(pids, extra = {}) {
	const out = [];
	const session = { 100: [], 110: [] };
	const parentSession = (pid) => (pid === 302 ? 100 : pid >= 205 && pid <= 208 ? 110 : 100);
	for (const pid of pids.filter((p) => p !== 100 && p !== 110 && p !== 300 && p !== 301)) {
		out.push(`p${pid}`, "fcwd", "tDIR", "n/", "f0", "tunix", `d0xc${pid}`, `n->0xa${pid}`, "f4", "tPIPE", `d0xe${pid}`, `n->0xf${pid}`, "f5", "tPIPE", `d0xf${pid}`, `n->0xe${pid}`);
		for (const f of extra[pid] ?? []) out.push(...f);
		session[parentSession(pid)].push("f9", "tunix", `d0xa${pid}`, `n->0xc${pid}`);
	}
	for (const [pid, files] of Object.entries(session)) if (pids.includes(Number(pid))) out.push(`p${pid}`, ...files);
	if (pids.includes(300)) out.push("p300", "f0", "tunix", "d0xa302", "n->0xc302"); // npx holds the same end
	return out.join("\n");
}
const EXTRA = {
	206: [["f12", "tunix", "d0xb206", "n->0xdead206"]],
	207: [["f12", "tIPv4", "d0x5d09", "n127.0.0.1:58552->127.0.0.1:58551"], ["f13", "tIPv4", "d0x5d0a", "n*:8080"]],
};
const fakeFiles = (calls) => async (pids) => (calls.push(pids), parseLsof(lsofText(pids, EXTRA)));

test("tool servers are what a session starts, directly or through npx, never a tool call's shell", () => {
	const found = toolServers(table(world()));
	assert.deepEqual(
		found.map((s) => s.proc.pid),
		[201, 202, 203, 204, 205, 206, 207, 208, 302, 601, 602, 603, 604, 605],
	);
	assert.deepEqual(found.find((s) => s.proc.pid === 302).chain.map((p) => p.pid), [301, 300, 100]);
	assert.deepEqual(toolServers(table([[300, 1, OLD, "npm exec x"], [301, 300, OLD, "node x.mjs"], [700, 1, OLD, "/opt/claude"], [701, 700, OLD, "bash -c x"], [702, 701, OLD, "node y.mjs"]])), []);
});

test("a tool server group at or above toolServerCopiesWarn is reported with copies and memory", async () => {
	const procs = table(world());
	const mem = new Map([...procs].map((p) => [p.pid, p.pid >= 200 && p.pid < 400 ? 150.4 : 10]));
	const calls = [];
	const groups = await toolServerReport(procs, { warn: 6, mem, now: NOW, openFiles: fakeFiles(calls) });
	assert.deepEqual(groups, [{ program: "node quiet-server.mjs", copies: 9, memMb: 1354, neverConnected: 6 }]);
	assert.equal(calls.length, 1, "one lsof call for the whole set, never one a copy");
	assert.ok(calls[0].includes(302) && calls[0].includes(300) && calls[0].includes(100), "the copies and the processes up to their sessions");
	assert.ok(!calls[0].includes(208), "a copy too young to judge is not read");
	assert.deepEqual(await toolServerReport(procs, { warn: 5, mem: null, now: NOW, openFiles: fakeFiles([]) }), [
		{ program: "node quiet-server.mjs", copies: 9, memMb: null, neverConnected: 6 },
		{ program: "uvx", copies: 5, memMb: null, neverConnected: 5 },
	]);
});

test("a group below the setting is not reported", async () => {
	const calls = [];
	assert.deepEqual(await toolServerReport(table(world()), { warn: 10, now: NOW, openFiles: fakeFiles(calls) }), []);
	assert.deepEqual(calls, [], "nothing to report reads no open files");
});

test("a copy with no peer after 2 minutes counts as never connected", async () => {
	const rows = [[100, 1, OLD, "/opt/claude"], ...[201, 202].map((pid) => [pid, 100, OLD, "node /srv/quiet-server.mjs"]), [203, 100, YOUNG, "node /srv/quiet-server.mjs"]];
	const procs = table(rows);
	const files = parseLsof(lsofText([100, 201, 202, 203], { 202: EXTRA[207] }));
	const [quiet, talker] = toolServers(procs);
	assert.equal(connected(quiet, files), false, "its stdio goes to its session, its inner pipe to itself");
	assert.equal(connected(talker, files), true);
	const r = await toolServerReport(procs, { warn: 2, now: NOW, openFiles: async () => files });
	assert.deepEqual(r, [{ program: "node quiet-server.mjs", copies: 3, memMb: null, neverConnected: 1 }]);
	// A copy gone before the read is not counted; an lsof that fails leaves the count unknown, never 0 or all.
	assert.equal((await toolServerReport(procs, { warn: 2, now: NOW, openFiles: async () => new Map() }))[0].neverConnected, 0);
	assert.equal((await toolServerReport(procs, { warn: 2, now: NOW, openFiles: async () => null }))[0].neverConnected, null);
});

test("the open files of real processes come from one lsof call", async () => {
	const files = await readOpenFiles([process.pid, 999_999]);
	// lsof may be missing on a CI machine: then the read is null, and the count unknown.
	if (files !== null) assert.ok(files.get(process.pid)?.some((f) => f.type));
	assert.deepEqual(parseLsof("p7\nf0\ntunix\nd0x1\nn->0x2\nx\np8"), new Map([[7, [{ type: "unix", dev: "0x1", name: "->0x2" }]], [8, []]]));
});

const LATER = Date.parse("Wed Nov 25 21:30:00 2026");
const RECENT = "Wed Nov 25 21:25:00 2026";

/** Each child's stdin is a local socket to its parent; `talking` pids also hold a network connection. */
function openFilesOf(procs, talking) {
	return async (pids) => {
		const out = [];
		for (const pid of pids) {
			out.push(`p${pid}`, "f0", "tunix", `d0xc${pid}`, `n->0xa${pid}`);
			for (const k of procs.filter((p) => p.ppid === pid)) out.push("f9", "tunix", `d0xa${k.pid}`, `n->0xc${k.pid}`);
			if (talking.includes(pid)) out.push("f12", "tIPv4", `d0x5${pid}`, "n127.0.0.1:58552->127.0.0.1:58551");
		}
		return parseLsof(out.join("\n"));
	};
}

const idleWorld = () =>
	table([
		[100, 1, OLD, "/opt/claude --output-format stream-json"],
		[201, 100, OLD, "node /srv/bridge.mjs"], // connected
		[202, 100, OLD, "node /srv/bridge.mjs"], // idle
		[203, 100, RECENT, "node /srv/bridge.mjs"], // under 10 minutes
		[204, 100, OLD, "node /srv/bridge.mjs"], // holds a never-touch process
		[304, 204, OLD, "keep-me"],
		[205, 100, OLD, "node /srv/bridge.mjs"], // its child is connected
		[305, 205, OLD, "python worker.py"],
		[206, 100, OLD, "node /srv/bridge.mjs"], // idle, with an idle child
		[306, 206, OLD, "python worker.py"],
		[207, 100, OLD, "node /srv/bridge.mjs"], // holds an agent session of its own
		[307, 207, OLD, "/opt/codex"],
		// no copy of this one ever connects: it may work through its session alone
		[601, 100, OLD, "caffeinate -i"],
		[602, 100, OLD, "caffeinate -i"],
		// the same short name from another command is not a copy
		[701, 100, OLD, "node /elsewhere/bridge.mjs"],
	]);

/** Three checks a minute apart. A SIGTERM ends a process, except the `stubborn` ones. */
async function daemonRun(settings = {}, { cpu = 95, level = 1, openFiles, stubborn = [] } = {}) {
	const procs = idleWorld();
	const gone = new Set();
	const signals = [];
	const lines = [];
	const signal = (pid, sig) => {
		signals.push([pid, sig]);
		if (sig === "SIGKILL" || (sig === "SIGTERM" && !stubborn.includes(pid))) gone.add(pid);
		return true;
	};
	let t = LATER;
	const cfg = resolveConfig({ holdSec: 1, neverTouch: ["keep-me", "--output-format stream-json"], ...settings }, { home: mkdtempSync(join(tmpdir(), "virama-")) });
	const d = createDaemon(cfg, {
		log: (l) => lines.push(l),
		sys: { signal, wait: async () => {}, run: () => true },
		readProcesses: () => procs.filter((p) => !gone.has(p.pid)),
		readCpu: () => cpu,
		readPressure: () => ({ level, ok: true }),
		readSwap: () => 40,
		readTop: async () => null,
		openFiles: openFiles ?? openFilesOf(procs, [201, 305]),
		now: () => t,
		mono: () => t,
	});
	for (let i = 0; i < 3; i++, t += 60_000) {
		d.check();
		await new Promise((done) => setImmediate(done));
	}
	const sent = (sig) => signals.filter((s) => s[1] === sig).map((s) => s[0]).sort();
	return { sent, signals, lines: lines.filter((l) => l.action === "end-idle-tool-servers") };
}

test("while hot, a tool server copy over 10 minutes old that never connected is ended and logged with the memory freed", async () => {
	for (const reading of [{ cpu: 95, level: 1 }, { cpu: 20, level: 4 }]) {
		const r = await daemonRun({}, reading);
		assert.deepEqual(r.sent("SIGTERM"), [202, 206, 306], "only the idle copies, each with its own processes, never the session");
		const [line] = r.lines;
		assert.deepEqual([line.result, line.processes, line.freedMemMb, line.forced], ["ended", 3, 3, 0]);
		assert.deepEqual(line.runs, [{ run: "node bridge.mjs", processes: 1, memMb: 1 }, { run: "node bridge.mjs", processes: 2, memMb: 2 }]);
		assert.equal(r.lines.length, 1, "nothing left to end: no more lines");
	}
	const forced = await daemonRun({}, { stubborn: [202] });
	assert.deepEqual([forced.sent("SIGKILL"), forced.lines[0].forced], [[202], 1], "one that ignores the stop is force-ended");
});

test("a copy that connects between the judge and the stop is kept", async () => {
	const procs = idleWorld();
	let reads = 0;
	// The first read finds 202 idle; by the recheck just before the stop it holds a connection.
	const openFiles = async (pids) => openFilesOf(procs, reads++ === 0 ? [201, 305] : [201, 305, 202])(pids);
	const r = await daemonRun({}, { openFiles });
	assert.deepEqual(r.sent("SIGTERM"), [206, 306], "202 is kept, the copy still idle is ended");
	assert.equal(r.lines[0].keptOnRecheck, 1);
	assert.deepEqual(r.lines[0].ends, [{ class: "idle-tool-server", why: "idle past its mark", run: "node bridge.mjs", freedMemMb: 2 }]);
});

test("no tool server is ended while cool, in a dry run, when switched off, or when open files are unreadable", async () => {
	assert.deepEqual((await daemonRun({}, { cpu: 20 })).signals, []);
	assert.deepEqual((await daemonRun({ endIdleToolServers: false })).signals, []);
	const dry = await daemonRun({ dryRun: true });
	assert.deepEqual([dry.signals, dry.lines[0].result], [[], "dry-run"]);
	const blind = await daemonRun({}, { openFiles: async () => null });
	assert.deepEqual([blind.signals, blind.lines[0].result], [[], "skipped: cannot read open files"]);
	const broken = await daemonRun({}, { openFiles: async () => { throw new Error("boom"); } });
	assert.deepEqual([broken.signals, broken.lines[0].result], [[], "failed: boom"]);
	assert.throws(() => resolveConfig({ endIdleToolServers: "yes" }), /endIdleToolServers must be true or false/);
});

test("a memory reading counts what top shows, compressed memory included, and finds fseventsd", async () => {
	const text = [
		"Processes: 600 total, 2 running, 598 sleeping, 2868 threads",
		"PhysMem: 14G used (3303M wired, 2125M compressor), 1785M unused.",
		"",
		"PID    COMMAND          MEM",
		"99955  searchpartyusera 14M",
		"99406  deleted_helper   2384K",
		"500    Google Chrome He 1536M+",
		"501    big              2G-",
		"14256  fseventsd        28G",
	].join("\n");
	const r = memoryReading(text);
	assert.equal(r.fseventsdMb, 28672);
	assert.deepEqual([...r.byPid], [[99955, 14], [99406, 2384 / 1024], [500, 1536], [501, 2048], [14256, 28672]]);
	assert.equal(memoryReading("PID COMMAND MEM\n1 launchd 9M").fseventsdMb, null);
	const real = await readTop();
	if (process.platform === "darwin") assert.ok(memoryReading(real).byPid.size > 0);
	else assert.ok(real === null || typeof real === "string");
});

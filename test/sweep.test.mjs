import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/config.mjs";
import { judge, sweep } from "../src/sweep.mjs";

const T = "Wed Nov 25 21:00:00 2026";
const cfg = (extra = {}) => resolveConfig({ statePath: join(mkdtempSync(join(tmpdir(), "virama-sweep-")), "p.json"), ...extra }, { home: tmpdir() });
const proc = (pid, command = `node /w/job-${pid}.mjs`, rssKb = 102400) => ({ pid, ppid: 1, stat: "S", cpu: 0, rssKb, started: 0, startKey: T, command });
const holder = (p, extra = {}) => ({ pid: p.pid, startKey: p.startKey, class: "test-class", mb: Math.round(p.rssKb / 1024), tree: [p], proof: { parentGone: true }, summary: { run: "node", processes: 1, memMb: 1 }, ...extra });

test("the judge ends a holder whose parent or session is gone, whatever its size", () => {
	const huge = proc(10, "node big.mjs", 64 * 1024 * 1024);
	assert.deepEqual(judge(holder(huge), cfg()), { end: true, why: "its parent is gone" });
	assert.deepEqual(judge(holder(proc(11, "node tiny.mjs", 1)), cfg()), { end: true, why: "its parent is gone" });
	assert.deepEqual(judge(holder(huge, { proof: { sessionGone: true } }), cfg()), { end: true, why: "its session is gone" });
});

test("the judge keeps an idle holder under its class's idle mark, and ends it past the mark", () => {
	const c = (idleMs) => holder(proc(12), { proof: { idleMs }, idleMarkMs: 600_000 });
	assert.deepEqual(judge(c(599_999), cfg()), { end: false, why: "idle under its mark" });
	assert.deepEqual(judge(c(600_000), cfg()), { end: true, why: "idle past its mark" });
	assert.deepEqual(judge(holder(proc(12), { proof: { idleMs: 10 ** 9 } }), cfg()).end, false, "no mark for its class: in doubt");
});

test("the judge keeps a holder when its proof is missing or says nothing", () => {
	assert.deepEqual(judge(holder(proc(13), { proof: null }), cfg()), { end: false, why: "no proof" });
	assert.deepEqual(judge(holder(proc(13), { proof: {} }), cfg()), { end: false, why: "in doubt" });
});

test("the judge never ends an owner app, an open owner session or the Outcome Factory engine, even with proof", () => {
	const kept = {
		"/Applications/Slack.app/Contents/MacOS/Slack": "an app",
		"/Users/u/Applications/Tool.app/Contents/MacOS/Tool": "an app",
		"/opt/homebrew/bin/claude": "an agent session",
		"/Applications/Claude.app/Contents/MacOS/claude --resume x": "an agent session",
		"codex": "an agent session",
		"node /x/Outcome Factory/engine/1.0.0/src/job-process.mjs": "the Outcome Factory engine",
	};
	for (const [command, why] of Object.entries(kept)) {
		const p = proc(20, command);
		assert.deepEqual(judge(holder(p), cfg()), { end: false, why }, command);
		// Anywhere in what the judge looks at: under the holder, or in the guard above it.
		assert.deepEqual(judge(holder(proc(21), { tree: [proc(21), p] }), cfg()), { end: false, why }, `${command} in the tree`);
		assert.deepEqual(judge(holder(proc(22), { guard: [proc(22), p] }), cfg()), { end: false, why }, `${command} in the guard`);
	}
});

/** A sweep over one fake finder. A SIGTERM ends a process, except the `stubborn` ones; nothing ends an `immortal` one. */
function setup(candidates, { stubborn = [], immortal = [], recheck = (cs) => cs.map((c) => c.proof), extra = {} } = {}) {
	const procs = candidates.flatMap((c) => c.tree);
	const gone = new Set();
	const signals = [];
	const waits = [];
	const lines = [];
	const finder = { action: "test-sweep", find: () => ({ candidates, kept: {} }), recheck };
	const run = () =>
		sweep(
			{
				finder,
				cfg: cfg(extra),
				log: (l) => lines.push(l),
				readProcesses: () => procs.filter((p) => !gone.has(p.pid)),
				sys: {
					wait: async (ms) => waits.push(ms),
					signal(pid, sig) {
						signals.push([pid, sig]);
						if (immortal.includes(pid)) return;
						if (sig === "SIGKILL" || (sig === "SIGTERM" && !stubborn.includes(pid))) gone.add(pid);
					},
				},
			},
			"memory",
		).then(() => lines.at(-1));
	return { run, signals, waits, sent: (sig) => signals.filter((s) => s[1] === sig).map((s) => s[0]) };
}

test("a holder whose proof changes between the judge and the end is kept", async () => {
	const back = proc(30);
	const s = setup([holder(back), holder(proc(31))], { recheck: (cs) => cs.map((c) => (c.pid === 30 ? { idleMs: 5 } : c.proof)) });
	const l = await s.run();
	assert.deepEqual(s.sent("SIGTERM"), [31], "only the holder whose proof still holds is stopped");
	assert.equal(l.keptOnRecheck, 1);
	// A recheck that cannot read the proof ends nothing.
	const blind = setup([holder(proc(32))], { recheck: () => null });
	const b = await blind.run();
	assert.deepEqual(blind.signals, []);
	assert.equal(b.result, "none ended: its proof changed");
});

test("a holder that ignores the stop for 10 seconds is force-ended", async () => {
	const s = setup([holder(proc(40))], { stubborn: [40] });
	const l = await s.run();
	assert.deepEqual([s.sent("SIGTERM"), s.sent("SIGKILL")], [[40], [40]]);
	assert.equal(s.waits[0], 10_000);
	assert.equal(l.forced, 1);
});

test("each sweep writes one record: each holder ended, its class, why, and the memory freed", async () => {
	const s = setup(
		[
			holder(proc(50, "node a.mjs", 200 * 1024), { class: "leftover-test", proof: { sessionGone: true }, summary: { run: "node a.mjs", processes: 1, memMb: 200 } }),
			holder(proc(51, "node b.mjs", 50 * 1024), { class: "idle-tool-server", proof: { idleMs: 700_000 }, idleMarkMs: 600_000, summary: { run: "node b.mjs", processes: 1, memMb: 50 } }),
			holder(proc(52, "node c.mjs", 80 * 1024), { proof: { idleMs: 1 }, idleMarkMs: 600_000 }),
			holder(proc(53, "node d.mjs", 70 * 1024)),
		],
		{ immortal: [53] },
	);
	// 53 outlives even the force-end: it is no holder ended, and frees nothing.
	const l = await s.run();
	assert.equal(l.action, "test-sweep");
	assert.deepEqual(l.ends, [
		{ class: "leftover-test", why: "its session is gone", run: "node a.mjs", freedMemMb: 200 },
		{ class: "idle-tool-server", why: "idle past its mark", run: "node b.mjs", freedMemMb: 50 },
	]);
	assert.equal(l.freedMemMb, 250);
	assert.deepEqual(l.kept, { "idle under its mark": 1 });
});

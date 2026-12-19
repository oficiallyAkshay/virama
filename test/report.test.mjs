import assert from "node:assert/strict";
import { test } from "node:test";
import { stepIns, summary } from "../src/report.mjs";

const L = (at, o) => ({ at: `2026-11-26T07:${at}Z`, ...o });

const log = [
	L("00:00.000", { action: "verdict", verdict: "hot", cpu: 100, pressure: 1, cause: "cpu" }),
	L("00:10.000", { action: "lower-bulk", result: "lowered", processes: 18 }),
	L("00:20.000", { action: "pause-bulk", result: "paused", processes: 6 }),
	L("01:00.000", { action: "verdict", verdict: "cool", cpu: 52, pressure: 1 }),
	L("01:00.100", { action: "resume", why: "cool", processes: 6 }),
	L("02:00.000", { action: "verdict", verdict: "hot", cpu: 60, pressure: 2, cause: "memory" }),
	L("02:01.000", { action: "end-dead-work", result: "no orphaned bulk runs" }),
	L("02:30.000", { action: "verdict", verdict: "cool", cpu: 40, pressure: 1 }),
	L("03:00.000", { action: "verdict", verdict: "hot", cpu: 70, pressure: 2, cause: "memory" }),
	L("03:01.000", { action: "quit-apps", app: "Slack", result: "asked to quit" }),
	L("03:40.000", { action: "verdict", verdict: "cool", cpu: 30, pressure: 1 }),
];

test("only episodes that acted count as step-ins", () => {
	const eps = stepIns(log);
	assert.equal(eps.length, 2, "the memory episode that did nothing is left out");
	assert.equal(eps[0].lowered, 18);
	assert.equal(eps[0].paused, 1);
	assert.equal(eps[0].resumed, 1);
	assert.deepEqual(eps[1].appsQuit, ["Slack"]);
});

test("the summary gives the count and the last step-in with trigger and resolution times", () => {
	const s = summary(log, { tz: "UTC" });
	assert.match(s, /^Step-ins so far: 2\n/);
	assert.match(s, /triggered 7:03:00 AM · quit Slack · memory · resolved 7:03:40 AM · CPU 70% to 30% · memory yellow to green/);
});

test("a vanished run is counted, and since filters older episodes", () => {
	const more = [...log, L("04:00.000", { action: "verdict", verdict: "hot", cpu: 99, pressure: 1, cause: "cpu" }), L("04:10.000", { action: "pause-bulk", result: "paused", processes: 3 }), L("05:00.000", { action: "verdict", verdict: "cool", cpu: 40, pressure: 1 }), L("05:00.100", { action: "resume", why: "cool", processes: 0 })];
	const s = summary(more, { since: "2026-11-26T07:03:50Z", tz: "UTC" });
	assert.match(s, /^Step-ins so far: 1\n/);
	assert.match(s, /1 runs paused \(3 processes\), 0 resumed, 1 gone/);
	assert.equal(summary([], {}), "Step-ins so far: 0\nLast step-in: none yet");
});

test("ended idle tool servers count as ended in a step-in", () => {
	const lines = [
		L("10:00.000", { action: "verdict", verdict: "hot", cpu: 95, pressure: 1, cause: "cpu" }),
		L("10:01.000", { action: "end-idle-tool-servers", result: "ended", processes: 2 }),
	];
	assert.match(summary(lines), /2 ended/);
});

test("an episode where only the leftover lever acted is a step-in, and a dry run is not", () => {
	const at = (o) => [
		L("10:00.000", { action: "verdict", verdict: "hot", cpu: 20, pressure: 2, cause: "memory" }),
		L("10:01.000", { action: "end-leftover-tests", ...o }),
		L("10:40.000", { action: "verdict", verdict: "cool", cpu: 30, pressure: 1 }),
	];
	assert.match(summary(at({ result: "ended", processes: 3 })), /3 ended/);
	assert.equal(stepIns(at({ result: "dry-run", processes: 2 })).length, 0);
	assert.equal(stepIns(at({ result: "none found" })).length, 0);
});

test("an episode that only quit apps is a step-in, read from the quit list the actor logs", () => {
	const lines = [
		L("20:00.000", { action: "verdict", verdict: "hot", cpu: 40, pressure: 4, cause: "memory" }),
		// The shape Actors.quitApps logs: one summary line with a `quit` list.
		L("20:01.000", { action: "quit-apps", cause: "memory", result: "quit", quit: ["Slack", "Figma"], listed: 3, kept: [], failed: [] }),
		L("20:40.000", { action: "verdict", verdict: "cool", cpu: 30, pressure: 1 }),
	];
	assert.deepEqual(stepIns(lines)[0]?.appsQuit, ["Slack", "Figma"]);
	assert.match(summary(lines, { tz: "UTC" }), /^Step-ins so far: 1\n.*quit Slack, Figma/);
	const none = lines.map((l) => (l.action === "quit-apps" ? { ...l, result: "none running", quit: [] } : l));
	assert.equal(stepIns(none).length, 0);
	const dry = lines.map((l) => (l.action === "quit-apps" ? { ...l, result: "dry-run", quit: [] } : l));
	assert.equal(stepIns(dry).length, 0);
});

test("an episode cut short by a restart is not shown as resolved", () => {
	const lines = [
		L("30:00.000", { action: "verdict", verdict: "hot", cpu: 97, pressure: 1, cause: "cpu" }),
		L("30:10.000", { action: "lower-bulk", result: "lowered", processes: 4 }),
		// Virama restarts: its first verdict is marked initial.
		L("31:00.000", { action: "start" }),
		L("31:01.000", { action: "verdict", verdict: "cool", cpu: 20, pressure: 1, initial: true }),
	];
	const [ep] = stepIns(lines);
	assert.equal(ep.cutShort, true);
	assert.equal(ep.end, undefined);
	assert.match(summary(lines, { tz: "UTC" }), /· cut short by a restart ·/);
	assert.doesNotMatch(summary(lines, { tz: "UTC" }), /resolved/);
});

test("an app that refused the quit is not counted as quit", () => {
	const lines = [
		L("40:00.000", { action: "verdict", verdict: "hot", cpu: 40, pressure: 4, cause: "memory" }),
		L("40:01.000", { action: "quit-apps", cause: "memory", result: "quit", quit: ["Slack", "Figma"], listed: 2, kept: [], failed: [] }),
		L("40:02.000", { action: "quit-apps", cause: "memory", result: "failed", quit: [], kept: [], failed: ["Figma"], exitCode: 1 }),
	];
	assert.deepEqual(stepIns(lines)[0].appsQuit, ["Slack"]);
});

test("every lever that ends work counts toward ended, and a cap or dry-run resume is not counted", () => {
	const lines = [
		L("50:00.000", { action: "verdict", verdict: "hot", cpu: 99, pressure: 4, cause: "memory" }),
		L("50:01.000", { action: "end-dead-work", result: "ended orphan", processes: 4, runs: [{ run: "tsc", processes: 4 }] }),
		L("50:02.000", { action: "end-leftover-tests", result: "ended", processes: 3, runs: [{ run: "node", processes: 3 }] }),
		L("50:03.000", { action: "end-idle-tool-servers", result: "dry-run", runs: [{ run: "mcp", processes: 2 }] }),
		L("50:04.000", { action: "resume", why: "cap", kind: "x", run: "jest", processes: 2 }),
		L("50:05.000", { action: "resume", why: "cool", result: "dry-run", paused: 1 }),
	];
	const [ep] = stepIns(lines);
	assert.equal(ep.ended, 7);
	assert.deepEqual(ep.acts.map((a) => a.what), ["tsc", "node"]);
	assert.equal(ep.resumed + ep.lost, 0);
});

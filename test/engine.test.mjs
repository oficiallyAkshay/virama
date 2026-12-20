import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig } from "../src/config.mjs";
import { decide, initialState } from "../src/engine.mjs";

// These tests step one check at a time, as if a check came every 10 s.
const cfg = resolveConfig({ intervalSec: 10, actSec: 10 });

function drive(readings, paused = () => 0) {
	let s = initialState();
	const actions = [];
	for (const r of readings) {
		const out = decide(s, r, cfg, paused(actions));
		s = out.state;
		actions.push(out.action);
	}
	return { s, actions };
}

const hot = { cpu: 95, pressure: 1 };
const mid = { cpu: 80, pressure: 1 };
const calm = { cpu: 30, pressure: 1 };

test("no step until CPU holds at the high mark for 30 seconds", () => {
	const { actions } = drive([hot, hot]);
	assert.deepEqual(actions.map((a) => a.kind), ["none", "none"]);
	const three = drive([hot, hot, hot]).actions;
	assert.deepEqual(three[2], { kind: "step", step: 1, cause: "cpu" });
});

test("one step per check, in order, then step 4 repeats", () => {
	const { actions } = drive([hot, hot, hot, hot, hot, hot, hot]);
	assert.deepEqual(actions.filter((a) => a.kind === "step").map((a) => a.step), [1, 2, 3, 4, 4]);
});

test("a dip below the high mark resets the hold", () => {
	const { actions } = drive([hot, hot, mid, hot, hot]);
	assert.ok(actions.every((a) => a.kind === "none"));
});

test("between the marks: no new step and no resume", () => {
	const { actions } = drive([hot, hot, hot, mid, mid, mid, mid], () => 1);
	assert.deepEqual(actions.slice(3).map((a) => a.kind), ["none", "none", "none", "none"]);
});

test("resume needs CPU under the low mark for 30 seconds and green memory, then one run per check", () => {
	const seq = [hot, hot, hot, hot, hot, hot, calm, calm, calm, calm, calm];
	const { actions, s } = drive(seq, () => 2);
	const tail = actions.slice(6).map((a) => a.kind);
	assert.deepEqual(tail, ["none", "none", "resume", "resume", "resume"]);
	assert.equal(s.verdict, "cool");
});

test("yellow memory blocks resume even with low CPU", () => {
	const seq = [hot, hot, hot, hot, ...Array(5).fill({ cpu: 20, pressure: 2 })];
	const { actions } = drive(seq, () => 1);
	assert.ok(!actions.some((a) => a.kind === "resume"));
});

test("memory pressure alone runs steps 1 and 2 only", () => {
	const mem = { cpu: 20, pressure: 2 };
	const { actions } = drive([mem, mem, mem, mem, mem, mem]);
	const steps = actions.filter((a) => a.kind === "step");
	assert.deepEqual(steps.map((a) => a.step), [1, 2]);
	assert.equal(steps[0].cause, "memory");
	assert.match(actions.at(-1).why, /memory/);
});

test("red memory counts as hot", () => {
	const red = { cpu: 10, pressure: 4 };
	assert.equal(drive([red, red, red]).actions[2].kind, "step");
});

test("readings every second, but at most one step per 10 s", () => {
	const fast = resolveConfig({});
	let s = initialState();
	const steps = [];
	let lastAct = -Infinity;
	for (let t = 0; t < 70; t++) {
		const out = decide(s, hot, fast, 0, t - lastAct >= fast.actSec);
		s = out.state;
		if (out.action.kind === "step") {
			steps.push([t, out.action.step]);
			lastAct = t;
		}
	}
	// Hot after 30 readings (30 s), then the next steps 10 s apart.
	assert.deepEqual(steps, [[29, 1], [39, 2], [49, 3], [59, 4], [69, 4]]);
});

test("after yellow memory the verdict turns cool only after 2 minutes of green, while CPU alone cools after 30 seconds", () => {
	const mem = { cpu: 20, pressure: 2 };
	const green = { cpu: 20, pressure: 1 };
	const dip = drive([mem, mem, mem, ...Array(11).fill(green), mem, ...Array(12).fill(green)]);
	assert.equal(dip.actions.filter((a) => a.why === "cooled").length, 1);
	assert.equal(dip.actions.at(-1).why, "cooled");
	assert.equal(drive([hot, hot, hot, green, green, green]).s.verdict, "cool");
});

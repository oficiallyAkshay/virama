// The daily sweep line: how often each cleaning lever ran in the last day, the memory each one freed, and the
// minutes the Mac was hot. Read back from the log, so a restart loses nothing.

import { freedMb } from "./spells.mjs";

/** The classes, in the order the line prints them. */
export const SWEEP_CLASSES = ["orphans", "leftoverTests", "idleToolServers", "fseventsd"];

const DAY_MS = 86_400_000;

/** The class of each lever's log line. */
const CLASS = { "end-dead-work": "orphans", "end-leftover-tests": "leftoverTests", "end-idle-tool-servers": "idleToolServers", "fseventsd-restart": "fseventsd" };

/** One `sweep-day` line from the log lines of the 24 hours before nowMs. */
export function sweepDay(lines, nowMs) {
	const from = nowMs - DAY_MS;
	const zero = () => Object.fromEntries(SWEEP_CLASSES.map((c) => [c, 0]));
	const sweeps = zero();
	const freed = zero();
	let hotMin = 0;
	for (const l of lines) {
		if (Date.parse(l.at) < from) continue;
		if (l.action === "reading") {
			if (l.verdict === "hot") hotMin++;
			sweeps.orphans += l.orphanSweeps ?? 0;
			continue;
		}
		const c = CLASS[l.action];
		if (!c) continue;
		freed[c] += freedMb(l);
		// A quiet orphan sweep is counted on the minute reading; a step-1 orphan pass logs a line of its own.
		if (c !== "orphans" || (l.cause !== "sweep" && /orphan/.test(l.result ?? ""))) sweeps[c]++;
	}
	return {
		action: "sweep-day",
		from: new Date(from).toISOString(),
		to: new Date(nowMs).toISOString(),
		hotMin,
		sweeps,
		freedMemMb: Object.fromEntries(SWEEP_CLASSES.map((c) => [c, Math.round(freed[c])])),
		logFrom: lines[0]?.at ?? null,
	};
}

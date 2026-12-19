// Builds the step-in summary from Virama's own action log, so no person or session has to.
// A step-in is one hot episode (verdict hot, then cool) in which Virama acted on at least one process.

import { PRESSURE, clock, newTotals, tally } from "./incidents.mjs";

export function stepIns(lines) {
	const episodes = [];
	let cur = null;
	for (const l of lines) {
		// A new Virama life marks its first verdict: an open episode was cut short by the restart, never resolved.
		if (l.action === "verdict" && l.initial && cur) {
			cur.cutShort = true;
			cur = null;
		}
		if (l.action === "verdict" && l.verdict === "hot") {
			cur = { start: l.at, cause: l.cause, cpuAtStart: l.cpu, pressureAtStart: l.pressure, ...newTotals() };
			episodes.push(cur);
			continue;
		}
		if (l.action === "verdict" && l.verdict === "cool" && cur) {
			cur.end = l.at;
			cur.cpuAtEnd = l.cpu;
			cur.pressureAtEnd = l.pressure;
			cur = null;
			continue;
		}
		// Resumes land after the episode ends; count them against the latest episode.
		const ep = cur ?? episodes.at(-1);
		if (ep) tally(ep, l);
	}
	return episodes.filter((e) => e.ended + e.lowered + e.paused + e.appsQuit.length > 0);
}

const time = (iso, tz) => (iso ? clock(iso, tz) : "not yet");
const pressure = (n) => PRESSURE[n] ?? "unknown";

/** The two-line summary: count, then the last step-in. */
export function summary(lines, { since = null, tz } = {}) {
	const eps = stepIns(since ? lines.filter((l) => l.at >= since) : lines);
	const last = eps.at(-1);
	if (!last) return "Step-ins so far: 0\nLast step-in: none yet";
	const did = [
		last.ended && `${last.ended} ended`,
		last.lowered && `${last.lowered} lowered`,
		last.paused && `${last.paused} runs paused (${last.pausedProcs} processes), ${last.resumed} resumed${last.lost ? `, ${last.lost} gone` : ""}`,
		last.appsQuit.length && `quit ${last.appsQuit.join(", ")}`,
	].filter(Boolean).join(", ");
	const cpu = last.cpuAtEnd === undefined ? `CPU ${last.cpuAtStart}%` : `CPU ${last.cpuAtStart}% to ${last.cpuAtEnd}%`;
	const mem = last.pressureAtEnd === undefined ? `memory ${pressure(last.pressureAtStart)}` : `memory ${pressure(last.pressureAtStart)} to ${pressure(last.pressureAtEnd)}`;
	const end = last.cutShort ? "cut short by a restart" : `resolved ${time(last.end, tz)}`;
	return `Step-ins so far: ${eps.length}\nLast step-in: triggered ${time(last.start, tz)} · ${did} · ${last.cause} · ${end} · ${cpu} · ${mem}`;
}

// Builds the step-in summary from Virama's own action log, so no person or session has to.
// A step-in is one hot episode (verdict hot, then cool) in which Virama acted on at least one process.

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
			cur = { start: l.at, cause: l.cause, cpuAtStart: l.cpu, pressureAtStart: l.pressure, ended: 0, lowered: 0, paused: 0, pausedProcs: 0, appsQuit: [], resumed: 0, vanished: 0 };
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
		if (!ep) continue;
		if (l.action === "end-dead-work" && /ended orphan|force-ended/.test(l.result ?? "")) ep.ended += l.processes ?? 0;
		else if (/^end-(leftover-tests|idle-tool-servers)$/.test(l.action) && l.result !== "dry-run") ep.ended += l.processes ?? 0;
		else if (l.action === "lower-bulk" && l.result === "lowered") ep.lowered += l.processes ?? 0;
		else if (l.action === "pause-bulk" && l.result === "paused") {
			ep.paused += 1;
			ep.pausedProcs += l.processes ?? 0;
		} else if (l.action === "quit-apps") {
			// The current log names the apps in a `quit` list; older logs wrote one line per app.
			if (Array.isArray(l.quit) && l.result === "quit") ep.appsQuit.push(...l.quit);
			// An app that refused the quit is logged later as failed: it was not quit.
			else if (l.result === "failed") {
				for (const app of l.failed ?? []) {
					const i = ep.appsQuit.lastIndexOf(app);
					if (i >= 0) ep.appsQuit.splice(i, 1);
				}
			}
			else if (/asked to quit/.test(l.result ?? "")) ep.appsQuit.push(l.app);
		} else if (l.action === "resume" && /^cool|^start|^stop/.test(l.why ?? "")) {
			if ((l.processes ?? 0) === 0) ep.vanished += 1;
			else ep.resumed += 1;
		}
	}
	return episodes.filter((e) => e.ended + e.lowered + e.paused + e.appsQuit.length > 0);
}

const time = (iso, tz = "America/New_York") =>
	iso ? new Date(iso).toLocaleTimeString("en-US", { hour12: true, timeZone: tz }) : "not yet";
const pressure = (n) => ({ 1: "green", 2: "yellow", 4: "red" })[n] ?? "unknown";

/** The two-line summary: count, then the last step-in. */
export function summary(lines, { since = null, tz = "America/New_York" } = {}) {
	const eps = stepIns(since ? lines.filter((l) => l.at >= since) : lines);
	const last = eps.at(-1);
	if (!last) return "Step-ins so far: 0\nLast step-in: none yet";
	const did = [
		last.ended && `${last.ended} ended`,
		last.lowered && `${last.lowered} lowered`,
		last.paused && `${last.paused} runs paused (${last.pausedProcs} processes), ${last.resumed} resumed${last.vanished ? `, ${last.vanished} gone` : ""}`,
		last.appsQuit.length && `quit ${last.appsQuit.join(", ")}`,
	].filter(Boolean).join(", ");
	const cpu = last.cpuAtEnd === undefined ? `CPU ${last.cpuAtStart}%` : `CPU ${last.cpuAtStart}% to ${last.cpuAtEnd}%`;
	const mem = last.pressureAtEnd === undefined ? `memory ${pressure(last.pressureAtStart)}` : `memory ${pressure(last.pressureAtStart)} to ${pressure(last.pressureAtEnd)}`;
	const end = last.cutShort ? "cut short by a restart" : `resolved ${time(last.end, tz)} ET`;
	return `Step-ins so far: ${eps.length}\nLast step-in: triggered ${time(last.start, tz)} ET · ${did} · ${last.cause} · ${end} · ${cpu} · ${mem}`;
}

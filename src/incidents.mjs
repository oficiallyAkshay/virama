// What Virama did in an incident, counted from its action log by one set of rules, and the time and
// pressure words every reader of the log prints. The report, the watch feed and the Held box all count here.

/** 12-hour time in the system time zone (tz undefined), or in the zone a caller names. */
export const clock = (iso, tz) => new Date(iso).toLocaleTimeString("en-US", { hour12: true, timeZone: tz });

/** macOS memory pressure levels by number. */
export const PRESSURE = { 1: "green", 2: "yellow", 4: "red" };

/** Empty totals for one incident. `acts` holds one entry per run or app acted on, in log order. */
export const newTotals = () => ({ ended: 0, lowered: 0, paused: 0, pausedProcs: 0, resumed: 0, lost: 0, appsQuit: [], acts: [] });

/**
 * Adds one log line to an incident's totals. Ended counts processes from every lever that ends work (dead work,
 * leftover test runs, idle tool servers); lowered counts processes; paused counts runs; an app that later refused
 * the quit is taken off again; a resume by the per-kind limit or a dry run is not counted. Returns the new acts.
 */
export function tally(t, l) {
	const acts = [];
	const each = (kind) => (l.runs ?? [{ run: l.run, processes: l.processes, cpu: l.cpu, memMb: l.memMb }]).map((r) => ({ kind, what: r.run, n: r.processes, cpu: r.cpu, memMb: r.memMb, at: l.at }));
	const result = l.result ?? "";
	switch (l.action) {
		case "end-dead-work":
			if (/ended orphan|force-ended/.test(result)) {
				t.ended += l.processes ?? 0;
				acts.push(...each("ended"));
			}
			break;
		case "end-leftover-tests":
		case "end-idle-tool-servers":
			if (result !== "dry-run" && l.processes > 0) {
				t.ended += l.processes;
				acts.push(...each("ended"));
			}
			break;
		case "lower-bulk":
			if (result === "lowered") {
				t.lowered += l.processes ?? 0;
				acts.push(...each("lowered"));
			}
			break;
		case "pause-bulk":
			if (/^paused/.test(result)) {
				t.paused += 1;
				t.pausedProcs += l.processes ?? 0;
				acts.push(...each("paused"));
			}
			break;
		case "quit-apps":
			// An app that refuses the quit is logged later as failed: it was not quit.
			if (result === "failed") {
				for (const app of l.failed ?? []) {
					const i = t.appsQuit.lastIndexOf(app);
					if (i >= 0) t.appsQuit.splice(i, 1);
					const j = t.acts.findLastIndex((a) => a.kind === "quit" && a.what === app);
					if (j >= 0) t.acts.splice(j, 1);
				}
				break;
			}
			// The current log names the apps in a `quit` list; older logs wrote one line per app.
			for (const app of result === "quit" && Array.isArray(l.quit) ? l.quit : /asked to quit/.test(result) ? [l.app] : []) {
				t.appsQuit.push(app);
				acts.push({ kind: "quit", what: app, at: l.at });
			}
			break;
		case "resume":
			if (l.why === "cap" || l.kind || result === "dry-run") break;
			if ((l.processes ?? 0) === 0) t.lost += 1;
			else t.resumed += 1;
			break;
	}
	t.acts.push(...acts);
	return acts;
}

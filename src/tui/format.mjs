// Turns Virama's action log into the lines `virama watch` prints. Pure: no terminal, no clock.

const TZ = "America/New_York";
// 12-hour Eastern time; the screen names the zone once, in its title.
export const clock = (iso, tz = TZ) => new Date(iso).toLocaleTimeString("en-US", { hour12: true, timeZone: tz });

export function since(ms) {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s} s`;
	const m = Math.floor(s / 60);
	return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
}

export const PRESSURE = { 1: "green", 2: "yellow", 4: "red" };

// icon and colour per kind of line; colours are Ink colour names
const KIND = {
	hot: { icon: "▲", color: "red", tag: "HOT" },
	cool: { icon: "●", color: "green", tag: "COOL" },
	clear: { icon: "✓", color: "green", tag: "CLEAR" },
	step: { icon: "↳", color: "yellow" },
	pause: { icon: "⏸", color: "yellow" },
	resume: { icon: "▶", color: "green" },
	gone: { icon: "✗", color: "red" },
	quit: { icon: "⏻", color: "yellow" },
	alert: { icon: "!", color: "red" },
	info: { icon: "·", color: "gray" },
};

/** Bytes as "1.2 GB" from a gigabyte up, else whole megabytes. */
export const formatBytes = (n) => (n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.round((n ?? 0) / 2 ** 20)} MB`);

/** Disk colour: red under the critical mark, yellow under the low mark, green otherwise; gray when Virama is down. */
export function diskColor(disk, down = false) {
	if (down) return "gray";
	if (disk.criticalPct != null && disk.freePct < disk.criticalPct) return "red";
	if (disk.lowPct != null && disk.freePct < disk.lowPct) return "yellow";
	return "green";
}

/** Free-space bar with a tick at each known mark; an unknown mark gets none (101 is off the end). */
export const diskBar = (disk, width) => bar(disk.freePct, width, disk.lowPct ?? 101, disk.criticalPct ?? null);

const dotted = (v) => (typeof v === "string" && /^\d+(\.\d+)*$/.test(v) ? v.split(".").map(Number) : null);

/** The "update ready" line from update.json, or null: no newer plain version means no line. */
export function updateNotice(u) {
	const cur = dotted(u?.current);
	const lat = dotted(u?.latest);
	if (!cur || !lat) return null;
	let newer = false;
	for (let i = 0; i < Math.max(cur.length, lat.length); i++) {
		const a = lat[i] ?? 0;
		const b = cur[i] ?? 0;
		if (a !== b) {
			newer = a > b;
			break;
		}
	}
	if (!newer) return null;
	const failed = u.lastResult === "failed" && u.lastAt && !Number.isNaN(Date.parse(u.lastAt)) ? ` · last update failed ${clock(u.lastAt)}` : null;
	return { text: `update ready: ${u.current} → ${u.latest} · run virama update`, failed };
}

/** Keeps the episode state that durations and totals need. Feed it log lines in order. */
export function createFormatter({ tz = TZ, trashPanda = () => null } = {}) {
	let ep = null;
	let key = 0;
	const line = (kind, at, text, extra = {}) => ({
		key: ++key,
		kind,
		at,
		time: at ? clock(at, tz) : "",
		text,
		group: kind === "hot" ? "start" : kind === "clear" ? "end" : ep ? "mid" : null,
		...KIND[kind],
		...extra,
	});

	return function format(l) {
		const out = [];
		switch (l.action) {
			case "verdict":
				if (l.verdict === "hot") {
					// An incident still bringing runs back is closed first, so its resumes never leak into the next one.
					if (ep) out.push(clearLine(l.at, " · hot again before every run came back"));
					ep = { start: Date.parse(l.at), lowered: 0, paused: 0, resumed: 0, lost: 0, ended: 0, apps: 0 };
					const why = l.cause === "memory" ? `memory ${PRESSURE[l.pressure] ?? "?"} · CPU ${l.cpu}%` : `CPU ${l.cpu}% for ${l.holdSec ?? 30} s · memory ${PRESSURE[l.pressure] ?? "?"}`;
					out.push(line("hot", l.at, why, { gap: true }));
				} else if (l.verdict === "cool" && l.initial) {
					// Virama restarted: its first reading is not a cool-down. Close any open incident as cut short.
					if (ep) {
						out.push(line("info", l.at, `Virama restarted · incident cut short · CPU ${l.cpu}%`, { dim: true }));
						const e = ep;
						ep = null;
						out.push(line("clear", l.at, `${since(Date.parse(l.at) - e.start)} · cut short by a restart`, { dim: true, group: "end" }));
					}
				} else if (l.verdict === "cool" && ep) {
					out.push(line("cool", l.at, `CPU ${l.cpu}% · memory ${PRESSURE[l.pressure] ?? "?"}${ep.paused - ep.resumed - ep.lost > 0 ? " · resuming one at a time" : ""}`));
					ep.coolAt = Date.parse(l.at);
					if (ep.resumed + ep.lost >= ep.paused) out.push(clearLine(l.at));
				}
				break;
			case "end-dead-work":
				if (/ended orphan|force-ended/.test(l.result ?? "")) {
					const runs = l.runs ?? [{ run: l.run, processes: l.processes }];
					if (ep) ep.ended += l.processes ?? 0;
					out.push(line("step", l.at, `step 1  ended ${runs.length} orphaned run${runs.length === 1 ? "" : "s"} (${l.processes} processes)${l.forced || /force/.test(l.result) ? " · forced" : ""}`));
				} else if (/no orphaned/.test(l.result ?? "")) out.push(line("step", l.at, "step 1  no orphaned runs", { dim: true }));
				break;
			case "trash-panda": {
				const why = String(l.reason ?? "?").replace(/-/g, " ");
				if (l.result === "started") {
					out.push(line("step", l.at, `cleanup started · ${why}${l.only === "worktrees" ? " · worktrees only" : ""}${freed(l.at)}`));
				} else if (l.result === "already-running") out.push(line("step", l.at, `cleanup already running · ${why}`, { dim: true }));
				else if (l.result === "failed") out.push(line("alert", l.at, `cleanup failed to start · ${why}${l.exitCode != null ? ` · exit ${l.exitCode}` : ""}`));
				else if (l.result === "dry-run") out.push(line("step", l.at, `cleanup (dry run) · ${why}`, { dim: true }));
				break;
			}
			case "spotlight-exclude":
				if (l.result === "added") out.push(line("info", l.at, `Spotlight now skips ${l.folders.map((p) => p.replace(/^\/Users\/[^/]+/, "~")).join(", ")}`));
				else if (l.result?.startsWith("failed")) out.push(line("alert", l.at, `Spotlight exclusions ${l.result}${l.error ? ` · ${l.error}` : ""}`));
				break;
			case "hot-report":
				if (l.indexerCpu > 0) out.push(line("info", l.at, `Spotlight indexer uses ${l.indexerCpu}% CPU`));
				if (typeof l.fseventsdMb === "number") out.push(line("info", l.at, `fseventsd holds ${l.fseventsdMb} MB`));
				for (const g of l.toolServers ?? []) out.push(line("info", l.at, toolServerText(g)));
				break;
			case "tool-servers":
				if (l.groups?.length) for (const g of l.groups) out.push(line("info", l.at, toolServerText(g)));
				else out.push(line("info", l.at, `no tool server in ${l.warnAt} or more copies`, { dim: true }));
				break;
			case "end-leftover-tests":
				if (l.processes > 0) {
					if (ep) ep.ended += l.processes;
					const n = l.runs.length;
					out.push(line("step", l.at, `memory  ended ${n} leftover test run${n === 1 ? "" : "s"} (${l.processes} processes) · freed ${l.freedMemMb} MB of memory`));
				} else out.push(line("step", l.at, `memory  ${l.result === "none found" ? "no leftover test runs" : `leftover test runs: ${l.result}`}`, { dim: true }));
				break;
			case "end-idle-tool-servers":
				if (l.processes > 0) {
					if (ep) ep.ended += l.processes;
					const n = l.runs.length;
					out.push(line("step", l.at, `ended ${n} idle tool server${n === 1 ? "" : "s"} (${l.processes} processes) · freed ${l.freedMemMb} MB of memory`));
				} else out.push(line("step", l.at, `idle tool servers: ${l.result}`, { dim: true }));
				break;
			case "quit-apps":
				if (Array.isArray(l.quit)) {
					if (ep) ep.apps += l.quit.length;
					const kept = l.kept?.length ? ` · kept ${l.kept.join(", ")} (busy)` : "";
					if (l.quit.length) out.push(line("quit", l.at, `step 2  quit ${l.quit.length} of ${l.listed} listed apps: ${l.quit.join(", ")}${kept}`));
					else out.push(line("step", l.at, `step 2  none of ${l.listed} listed apps open${kept}`, { dim: true }));
				} else if (/asked to quit/.test(l.result ?? "")) {
					if (ep) ep.apps++;
					out.push(line("quit", l.at, `step 2  quit ${l.app}`)); // older log lines, one per app
				} else if (/no apps listed/.test(l.result ?? "")) out.push(line("step", l.at, "step 2  no apps listed", { dim: true }));
				break;
			case "lower-bulk":
				if (l.result === "lowered") {
					if (ep) ep.lowered += l.processes ?? 0;
					const n = l.runs?.length ?? 1;
					out.push(line("step", l.at, l.runs ? `step 3  lowered ${n} run${n === 1 ? "" : "s"} (${l.processes} processes)` : `step 3  lowered ${l.run} (${l.processes})`));
				}
				break;
			case "pause-bulk":
				if (l.result === "paused" || /^paused/.test(l.result ?? "")) {
					if (ep) ep.paused++;
					out.push(line("pause", l.at, `${l.cause === "by hand" ? "by hand" : "step 4 "} paused ${l.run} (${l.processes})`));
				}
				break;
			case "cap-pause":
				// The per-kind limit holds a run whether the Mac is hot or cool: it waits its turn, it is not an incident step.
				if (/^paused/.test(l.result ?? "")) out.push(line("info", l.at, `${l.run} (${l.processes}) waits its turn · ${l.cap} at a time`, { dim: true }));
				break;
			case "resume": {
				if (l.why === "cap" || l.kind) {
					out.push(line("info", l.at, `${l.run} (${l.processes}) took its turn · waited ${since(Date.parse(l.at) - Date.parse(l.pausedSince))}`, { dim: true }));
					break;
				}
				const held = l.pausedSince ? ` · paused ${since(Date.parse(l.at) - Date.parse(l.pausedSince))}` : "";
				const mem = l.memMbAtPause !== undefined ? ` · memory ${l.memMbAtPause} → ${l.memMbAtResume} MB` : "";
				if (ep) {
					// Inside an incident each resume is counted; the CLEAR line gives the totals.
					if ((l.processes ?? 0) === 0) ep.lost++;
					else ep.resumed++;
				} else if ((l.processes ?? 0) === 0) {
					out.push(line("gone", l.at, `resumed ${l.run} · GONE${held}`));
					out.push(line("info", null, "its session ended while it was paused; the run was lost", { indent: true }));
				} else {
					out.push(line("resume", l.at, `resumed ${l.run} (${l.processes})${held}${mem}`));
				}
				if (ep?.coolAt && ep.resumed + ep.lost >= ep.paused) out.push(clearLine(l.at));
				break;
			}
			case "safety-check":
				if (l.alert) out.push(line("alert", l.at, `${l.run}: processes still stopped after resume`));
				break;
			case "swap":
				out.push(line("info", l.at, `${l.result} (${l.swapPct}%)`));
				break;
			case "start":
				break; // the marks show in the status bar
			case "error":
				out.push(line("alert", l.at, `error: ${l.result}`));
				break;
		}
		return out;

		// What the cleanup Virama started freed: its finished run if it began within a minute of this line, else its run so far.
		function freed(at) {
			let tp = null;
			try {
				tp = trashPanda();
			} catch {}
			if (tp?.last?.by === "virama" && Date.parse(tp.last.startedAt) >= Date.parse(at) - 60_000) return ` · freed ${formatBytes(tp.last.freedBytes)}`;
			if (tp?.run?.by === "virama") return ` · running · ${formatBytes(tp.run.freedBytes)} freed so far`;
			return "";
		}

		function clearLine(at, note = "") {
			const e = ep;
			ep = null;
			const parts = [since(Date.parse(at) - e.start)];
			if (e.ended) parts.push(`${e.ended} ended`);
			if (e.apps) parts.push(`${e.apps} apps quit`);
			if (e.lowered) parts.push(`${e.lowered} lowered`);
			if (e.paused) parts.push(`${e.paused} paused · ${e.resumed} resumed${e.lost ? ` · ${e.lost} lost (session ended while paused)` : ""}`);
			if (parts.length === 1) parts.push("nothing to do");
			return line("clear", at, parts.join(" · ") + note, parts.length === 2 && parts[1] === "nothing to do" ? { dim: true } : {});
		}
	};
}

/** One tool server program in many copies: copies, memory, and how many never connected ("?" when unknown). */
function toolServerText(g) {
	return `tool server ${g.program}: ${g.copies} copies · ${g.memMb ?? "?"} MB · ${g.neverConnected ?? "?"} never connected`;
}

/** A CPU bar of `width` cells, with the high mark drawn as a tick. */
export function bar(pct, width = 24, highMark = 90, lowMark = null) {
	const full = Math.round((Math.max(0, Math.min(100, pct)) / 100) * width);
	const tick = Math.round((highMark / 100) * width);
	const low = lowMark === null ? -1 : Math.round((lowMark / 100) * width);
	let s = "";
	// Marks show on the empty part as ┊, and as ╏ over the filled part, so both stay visible.
	for (let i = 0; i < width; i++) s += i === tick || i === low ? (i < full ? "╏" : "┊") : i < full ? "█" : "░";
	return s;
}

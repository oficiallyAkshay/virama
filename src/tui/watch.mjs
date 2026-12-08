// `virama watch`: the whole window. Title on top, the incident feed in the middle, the live boxes at the bottom.
// Every number on screen comes from Virama itself (its live file and its action log): the screen never samples on its own.

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, watch as fsWatch } from "node:fs";
import { Box, Text, render, useApp, useInput, useStdin, useWindowSize } from "ink";
import React, { useEffect, useRef, useState } from "react";
import { readProcesses } from "../proc.mjs";
import { readRecord } from "../record.mjs";
import { PRESSURE, bar, clock as clockOf, createFormatter, diskBar, diskColor, formatBytes, since, updateNotice } from "./format.mjs";

const h = React.createElement;
// Four colours only: red = hot or wrong, yellow = Virama acted or is about to, green = fine, gray = everything else.
const LEVEL = { green: "green", yellow: "yellow", red: "red" };
// The HOT mark turns one frame per redraw (once a second), so it adds no frames of its own.
const DOTS = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const PAUSED_MEM_EVERY = 5; // seconds between process-table reads for the paused runs
const STALE_MS = 5000; // Virama writes its live file every second; older than this means it is not running.
const UPDATE_EVERY_MS = 60_000; // the update file changes about once a day, so it is read once a minute

function parse(text) {
	return text.split("\n").flatMap((l) => {
		if (!l.trim()) return [];
		try {
			return [JSON.parse(l)];
		} catch {
			return [];
		}
	});
}

function readLive(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

const GUTTER = { start: "┌", mid: "│", end: "└" };
const rowHeight = (r) => (r.gap ? 2 : 1);

function Row({ r }) {
	const g = r.group ? h(Text, { color: "gray" }, `${GUTTER[r.group]} `) : h(Text, null, "  ");
	if (r.indent) return h(Text, { wrap: "truncate" }, g, h(Text, { color: "gray" }, `            ↳ ${r.text}`));
	return h(
		Box,
		{ flexDirection: "column", flexShrink: 0 },
		r.gap ? h(Text, null, " ") : null,
		h(
			Text,
			{ wrap: "truncate" },
			g,
			h(Text, { color: "gray" }, `${r.time.padEnd(12)}`),
			h(Text, { color: r.color, bold: !!r.tag }, `${r.icon} `),
			r.tag ? h(Text, { color: r.color, bold: true }, `${r.tag.padEnd(6)}`) : null,
			h(Text, { color: r.tag ? r.color : r.dim ? "gray" : undefined }, r.text),
		),
	);
}

const label = (t) => h(Text, { color: "gray" }, t.padEnd(8));

/** fseventsd's memory, its restart limit, and the last restart. */
export const fseventsdText = (f) => ` · fseventsd ${f.mb} MB${f.limitMb ? ` / ${f.limitMb} MB` : ""}${f.lastRestartAt ? ` · restarted ${clockOf(f.lastRestartAt)}` : ""}`;

export function StatusBar({ live, down, hotSince, columns, tp }) {
	// The bars move once a second with Virama's reading: no glide frames in between, which kept the screen near 13 percent of a core.
	const shown = { cpu: live?.cpu ?? 0, mem: live?.mem?.usedPct ?? 0 };
	const hi = live?.highMark ?? 90;
	const lo = live?.lowMark ?? 70;
	const hold = live?.holdSec ?? 30;
	const hot = !down && live?.verdict === "hot";
	const cpu = Math.round(shown.cpu);
	// While hot the CPU bar stays red until Virama calls cool, whatever the reading.
	const cpuColor = down ? "gray" : hot || cpu >= hi ? "red" : cpu >= lo ? "yellow" : "green";
	const pressure = PRESSURE[live?.pressure] ?? "green";
	const memColor = down ? "gray" : (LEVEL[pressure] ?? "gray");
	const showTrigger = columns >= 100;
	// The bars take what is left after the text, so the boxes fit any window width.
	// Room kept for the state text: long while hot or down, short while cool.
	const stateRoom = down || hot ? 40 : live?.hotForSec > 0 ? 14 : 6;
	// The Disk row's text (percent, free GB, the cleanup piece) must fit too, so it caps the bar width as well.
	const disk = live?.disk ?? null;
	const cleaning = disk && tp?.run?.by === "virama" ? ` · cleanup running · ${formatBytes(tp.run.freedBytes)} freed` : "";
	const diskText = disk ? ` ${String(Math.round(disk.freePct)).padStart(3)}%` : "";
	const diskGb = disk ? ` ${(disk.freeBytes / 2 ** 30).toFixed(1)} GB free` : "";
	const diskRoom = disk ? diskText.length + diskGb.length + cleaning.length + (showTrigger ? 8 : 0) : 0;
	const barWidth = Math.max(8, Math.min(30, columns - 4 - 8 - 5 - 24 - stateRoom - (showTrigger ? 24 : 0), columns - 4 - 8 - diskRoom));

	let state;
	if (down) {
		state = h(Text, { color: "red", bold: true }, live ? `✗ Virama not running · last reading ${clockOf(live.at)}` : "✗ Virama not running");
	} else if (hot) {
		// How long it has been hot, and the countdown to cool (CPU under the low mark and memory green for the hold time).
		const toCool = live.coolForSec > 0 ? `cool in ${Math.max(0, hold - live.coolForSec)} s` : `cool needs < ${lo}%${live.pressure !== 1 ? " and memory green" : ""}`;
		state = h(
			Text,
			null,
			h(Text, { color: "red", bold: true }, DOTS[Math.floor(Date.now() / 1000) % DOTS.length], ` HOT${hotSince ? ` ${since(Date.now() - hotSince)}` : ""}`),
			h(Text, { color: live.coolForSec > 0 ? "green" : "gray" }, ` · ${toCool}`),
		);
	} else if (live.hotForSec > 0) state = h(Text, { color: "yellow", bold: true }, `▲ hot in ${Math.max(0, hold - live.hotForSec)} s`);
	else state = h(Text, { color: "green", bold: true }, "cool");

	const m = live?.mem;
	return h(
		Box,
		{ borderStyle: "round", borderColor: down || hot ? "red" : live?.hotForSec > 0 ? "yellow" : "gray", paddingX: 1, flexDirection: "column", flexShrink: 0 },
		h(
			Box,
			null,
			h(
				Text,
				{ wrap: "truncate" },
				label("CPU"),
				h(Text, { color: cpuColor }, bar(cpu, barWidth, hot ? lo : hi)), // one mark: the one that matters next (90% while cool, 70% while hot)
				h(Text, { color: cpuColor, bold: true }, ` ${String(cpu).padStart(3)}% `),
				state,
				live?.dryRun ? h(Text, { color: "yellow" }, " · dry run") : null,
				live ? h(Text, { color: "gray" }, `  load ${live.load ?? "?"} / ${live.cores ?? "?"} cores`) : null,
			),
			h(Box, { flexGrow: 1 }),
			// ▲ the level that turns it hot; ▼ the level it must drop under to cool.
			showTrigger ? h(Text, { color: "gray", wrap: "truncate" }, hot ? `▼ ${lo}%` : `▲ ${hi}%`) : null,
		),
		h(
			Box,
			null,
			h(
				Text,
				{ wrap: "truncate" },
				label("Memory"),
				h(Text, { color: memColor }, bar(Math.round(shown.mem), barWidth, 101)),
				h(Text, { color: memColor, bold: true }, ` ${String(Math.round(shown.mem)).padStart(3)}%`),
				m ? h(Text, { color: "gray" }, ` ${m.usedGb.toFixed(1)}/${Math.round(m.totalGb)} GB`) : null,
				live?.swap != null ? h(Text, { color: "gray" }, ` · swap ${live.swap}%`) : null,
				live?.fseventsd?.mb != null ? h(Text, { color: live.fseventsd.limitMb && live.fseventsd.mb >= live.fseventsd.limitMb ? "red" : "gray" }, fseventsdText(live.fseventsd)) : null,
			),
			h(Box, { flexGrow: 1 }),
			// Shown as red at the owner's call; Virama still acts at macOS pressure yellow.
			showTrigger ? h(Text, { color: "gray", wrap: "truncate" }, "▲ red") : null,
		),
		disk
			? h(
					Box,
					null,
					h(
						Text,
						{ wrap: "truncate" },
						label("Disk"),
						h(Text, { color: diskColor(disk, down) }, diskBar(disk, barWidth)),
						h(Text, { color: diskColor(disk, down), bold: true }, diskText),
						h(Text, { color: "gray" }, diskGb),
						cleaning ? h(Text, { color: down ? "gray" : "yellow" }, cleaning) : null,
					),
					h(Box, { flexGrow: 1 }),
					// ▼ the free level it falls under to count as low.
					showTrigger && disk.lowPct != null ? h(Text, { color: "gray", wrap: "truncate" }, `▼ ${disk.lowPct}%`) : null,
				)
			: null,
	);
}

const ACT = {
	paused: { icon: "⏸", color: "yellow", word: "paused" },
	lowered: { icon: "↓", color: "yellow", word: "lowered" },
	ended: { icon: "✗", color: "red", word: "ended" },
	quit: { icon: "⏻", color: "yellow", word: "quit" },
};

const usage = (cpu, mb) => [cpu !== undefined ? `CPU ${cpu}%` : null, mb !== undefined ? `${mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`}` : null].filter(Boolean).join(" · ");

/** One line: what on the left, its CPU and memory next to it, the time on the right. */
function HeldRow({ icon, color, what, use, when }) {
	return h(
		Box,
		null,
		h(Text, { wrap: "truncate" }, h(Text, { color }, `  ${icon} `), h(Text, null, what), use ? h(Text, { color: "gray" }, `  ${use}`) : null),
		h(Box, { flexGrow: 1, minWidth: 2 }),
		h(Text, { color: "gray", wrap: "truncate" }, when),
	);
}

const recentOf = (acts) => acts.filter((a) => a.kind !== "paused").slice(-4);

/** What Virama is holding right now, and what it did in the latest incident. Shown only while hot or holding runs. */
function Held({ paused: all, memNow, acts, hot, maxRows = 99 }) {
	const now = Date.now();
	// Runs held by the per-kind limit wait their turn; they are not part of an incident.
	const paused = all.filter((p) => p.reason !== "cap");
	const waiting = all.filter((p) => p.reason === "cap");
	const counts = ["paused", "lowered", "ended", "quit"].map((k) => [k, acts.filter((a) => a.kind === k).reduce((n, a) => n + (a.n ?? 1), 0)]).filter(([, n]) => n);
	const runs = [...paused.map((p) => ({ kind: "paused", p })), ...waiting.map((p) => ({ kind: "waiting", p }))];
	const fit = runs.length > maxRows ? runs.slice(0, Math.max(0, maxRows - 1)) : runs;
	const more = runs.length - fit.length; // hidden runs only: recent actions are in the log too
	// Recent actions take only the rows the runs leave free.
	const recent = hot && !more ? recentOf(acts).slice(0, maxRows - fit.length) : [];
	const shown = [...fit, ...recent.map((a) => ({ kind: "act", a }))];
	return h(
		Box,
		{ borderStyle: "round", borderColor: paused.length ? "yellow" : "gray", paddingX: 1, flexDirection: "column", flexShrink: 0 },
		h(
			Text,
			{ wrap: "truncate" },
			h(Text, { bold: true }, "Held now  "),
			paused.length ? h(Text, { color: "yellow", bold: true }, `${paused.length} paused`) : h(Text, { color: "gray" }, "nothing paused"),
			waiting.length ? h(Text, { color: "gray" }, `   ${waiting.length} waiting their turn`) : null,
			hot && counts.length ? h(Text, { color: "gray" }, `   this incident: ${counts.map(([k, n]) => `${n} ${ACT[k].word}`).join(" · ")}`) : null,
		),
		...shown.map((r, i) => {
			if (r.kind === "paused")
				// CPU it was using when paused (it uses none now); memory it holds now
				return h(HeldRow, { key: r.p.id, icon: ACT.paused.icon, color: "yellow", what: `${r.p.label} (${r.p.procs.length})`, use: usage(r.p.cpuAtPause, memNow[r.p.id] ?? r.p.memMbAtPause), when: `${clockOf(r.p.pausedAt)} · ${since(now - Date.parse(r.p.pausedAt))}` });
			if (r.kind === "waiting")
				return h(HeldRow, { key: r.p.id, icon: "…", color: "gray", what: `${r.p.label} (${r.p.procs.length}) waits its turn`, use: usage(undefined, memNow[r.p.id] ?? r.p.memMbAtPause), when: `${clockOf(r.p.pausedAt)} · ${since(now - Date.parse(r.p.pausedAt))}` });
			const a = r.a;
			return h(HeldRow, { key: `a${i}`, icon: ACT[a.kind].icon, color: ACT[a.kind].color, what: `${ACT[a.kind].word} ${a.what}${a.n ? ` (${a.n})` : ""}`, use: usage(a.cpu, a.memMb), when: clockOf(a.at) });
		}),
		more ? h(Text, { color: "gray" }, `  +${more} more`) : null,
	);
}

export function App({ cfg, logPath, replayFrom }) {
	const { exit } = useApp();
	const { columns, rows: height } = useWindowSize();
	const [rows, setRows] = useState([]);
	const [hotSince, setHotSince] = useState(0);
	const [live, setLive] = useState(() => readLive(cfg.livePath));
	const tpPath = `${cfg.trashPandaDir}/live.json`;
	const [tp, setTp] = useState(() => readLive(tpPath)); // trash-panda's own live file; null when absent
	const tpRef = useRef(tp); // the formatter asks for it when it prints a cleanup line
	const [update, setUpdate] = useState(() => readLive(cfg.updatePath));
	const [now, setNow] = useState(Date.now());
	const [pausedRuns, setPausedRuns] = useState([]);
	const [acts, setActs] = useState([]);
	const [memNow, setMemNow] = useState({});
	const [scroll, setScroll] = useState(0); // feed lines scrolled up from the newest
	const fmt = useRef(null);
	fmt.current ??= createFormatter({ trashPanda: () => tpRef.current });
	const offset = useRef(0);

	const { isRawModeSupported } = useStdin();
	useInput(
		(input, key) => {
			if (input === "q") exit();
			else if (key.upArrow) setScroll((s) => s + 1);
			else if (key.downArrow) setScroll((s) => Math.max(0, s - 1));
			else if (key.pageUp) setScroll((s) => s + 10);
			else if (key.pageDown) setScroll((s) => Math.max(0, s - 10));
			else if (key.end) setScroll(0);
		},
		{ isActive: isRawModeSupported },
	);

	useEffect(() => {
		const take = (lines) => {
			const add = [];
			for (const l of lines) {
				if (l.action === "verdict" && l.verdict === "hot") {
					setHotSince(Date.parse(l.at));
					setActs([]); // a new incident: start its tally
				}
				// What the Held box lists: one entry per run acted on, from the summary line's detail.
				const acted = [];
				const each = (kind) => (l.runs ?? [{ run: l.run, processes: l.processes, cpu: l.cpu, memMb: l.memMb }]).map((r) => ({ kind, what: r.run, n: r.processes, cpu: r.cpu, memMb: r.memMb }));
				if (l.action === "lower-bulk" && l.result === "lowered") acted.push(...each("lowered"));
				else if (l.action === "pause-bulk" && /^paused/.test(l.result ?? "")) acted.push(...each("paused"));
				else if (l.action === "end-dead-work" && /ended orphan|force-ended/.test(l.result ?? "")) acted.push(...each("ended"));
				else if (l.action === "quit-apps") acted.push(...(l.quit ?? (/asked to quit/.test(l.result ?? "") ? [l.app] : [])).map((a) => ({ kind: "quit", what: a })));
				if (acted.length) setActs((a) => [...a, ...acted.map((x) => ({ ...x, at: l.at }))]);
				add.push(...fmt.current(l));
			}
			if (add.length) setRows((r) => [...r, ...add].slice(-2000));
		};
		// Replay what happened since replayFrom, then follow new lines.
		if (existsSync(logPath)) {
			const text = readFileSync(logPath, "utf8");
			offset.current = Buffer.byteLength(text);
			const all = parse(text);
			// Started during an incident: begin at its HOT line, so the feed knows the incident it joins.
			let from = replayFrom;
			if (from) {
				const lastVerdict = all.filter((l) => l.action === "verdict" && l.at < from).at(-1);
				if (lastVerdict?.verdict === "hot" && !lastVerdict.initial) from = lastVerdict.at;
			}
			take(all.filter((l) => !from || l.at >= from));
		}
		const readNew = () => {
			try {
				const size = statSync(logPath).size;
				if (size < offset.current) offset.current = 0; // the log was rotated
				if (size === offset.current) return;
				const fd = openSync(logPath, "r");
				const buf = Buffer.alloc(size - offset.current);
				readSync(fd, buf, 0, buf.length, offset.current);
				closeSync(fd);
				offset.current = size;
				take(parse(buf.toString("utf8")));
			} catch {}
		};
		let watcher = null;
		try {
			watcher = fsWatch(logPath, readNew);
		} catch {}
		const poll = setInterval(readNew, 1000);
		return () => {
			clearInterval(poll);
			watcher?.close();
		};
	}, [logPath, replayFrom]);

	// Virama's own reading, once a second: the screen shows what Virama sees, never its own sample.
	useEffect(() => {
		let tick = -1;
		const t = setInterval(() => {
			setLive(readLive(cfg.livePath));
			tpRef.current = readLive(tpPath);
			setTp(tpRef.current);
			setNow(Date.now());
			const runs = readRecord(cfg.statePath).runs;
			setPausedRuns(runs);
			if (runs.length && ++tick % PAUSED_MEM_EVERY === 0) {
				// Memory each paused run holds right now, from the process table: every 5 s, since each read starts ps.
				const procs = readProcesses();
				const m = {};
				for (const r of runs) m[r.id] = Math.round(r.procs.reduce((n, p) => n + (procs.find((q) => q.pid === p.pid && q.startKey === p.startKey)?.rssKb ?? 0), 0) / 1024);
				setMemNow(m);
			}
		}, 1000);
		return () => clearInterval(t);
	}, [cfg.livePath, cfg.statePath, tpPath]);

	// The update file changes about once a day: read it now and then once a minute.
	useEffect(() => {
		const t = setInterval(() => setUpdate(readLive(cfg.updatePath)), UPDATE_EVERY_MS);
		return () => clearInterval(t);
	}, [cfg.updatePath]);
	const notice = updateNotice(update);

	const down = !live || now - Date.parse(live.at) > STALE_MS;
	const hot = !down && live.verdict === "hot";
	const showHeld = hot || pausedRuns.length > 0;
	const heldRowsAll = pausedRuns.length + (hot ? recentOf(acts).length : 0);
	// Rows the title (1), the notice (0 or 1) and the status box take: its border (2) plus CPU, Memory and, with disk data, Disk.
	const chrome = 1 + (notice ? 1 : 0) + (live?.disk ? 5 : 4);
	const heldMax = Math.max(1, Math.floor((height - chrome) / 3) - 3);
	const heldHeight = showHeld ? 3 + Math.min(heldRowsAll, heldMax) : 0;
	// The feed fills the space between the title and the boxes; the newest line sits just above the boxes.
	const room = Math.max(1, height - chrome - heldHeight);
	const maxScroll = Math.max(0, rows.reduce((n, r) => n + rowHeight(r), 0) - room);
	const skip = Math.min(scroll, maxScroll);
	const visible = [];
	let used = 0;
	let skipped = 0;
	for (let i = rows.length - 1; i >= 0; i--) {
		const hgt = rowHeight(rows[i]);
		if (skipped < skip) {
			skipped += hgt;
			continue;
		}
		if (used + hgt > room) break;
		visible.unshift(rows[i]);
		used += hgt;
	}

	return h(
		Box,
		{ flexDirection: "column", height, width: columns },
		h(
			Box,
			{ flexShrink: 0 },
			h(Text, { bold: true, wrap: "truncate" }, "◆ virama", h(Text, { color: "gray", bold: false }, "  watch")),
			h(Box, { flexGrow: 1 }),
			h(Text, { color: "gray", wrap: "truncate" }, skip ? `scrolled up ${skip} · end to return · q quit` : "↑↓ scroll · q quit"),
		),
		notice
			? h(
					Text,
					{ wrap: "truncate" },
					h(Text, { color: "yellow" }, notice.text),
					notice.failed ? h(Text, { color: "red" }, notice.failed) : null,
				)
			: null,
		h(
			Box,
			{ flexDirection: "column", flexGrow: 1, justifyContent: "flex-end", overflow: "hidden" },
			rows.length === 0 ? h(Text, { color: "gray" }, "  no step-ins yet in this window") : null,
			...visible.map((r) => h(Row, { key: r.key, r })),
		),
		h(StatusBar, { live, down, hotSince, columns, tp }),
		showHeld ? h(Held, { paused: pausedRuns, memNow, acts, hot, maxRows: heldMax }) : null,
	);
}

export function watch({ cfg, logPath, replayFrom }) {
	// The alternate screen holds the whole window, so the title stays on top and a resize redraws cleanly.
	return render(h(App, { cfg, logPath, replayFrom }), { alternateScreen: true });
}

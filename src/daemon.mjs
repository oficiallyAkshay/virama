// The always-on loop: read, decide, act, log. One action per check.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { Actors, label, realSys } from "./actors.mjs";
import { decide, initialState } from "./engine.mjs";
import { createFseventsd } from "./fseventsd.mjs";
import { createHooks } from "./hooks.mjs";
import { memoryReading, readTop } from "./memreader.mjs";
import { mainProc, runName } from "./names.mjs";
import { findRuns, readProcesses } from "./proc.mjs";
import { readLog, takeInstanceLock, writeLive, writeVerdict } from "./record.mjs";
import { spellCheck, spellLine, spellTracker } from "./spells.mjs";
import { sweepDay } from "./sweeps.mjs";
import { performance } from "node:perf_hooks";
import { cpuMeter, diskFreePct, memoryPressure, memoryUse, readSysctl, swapUsedPct } from "./sensor.mjs";
import { readOpenFiles, toolServerReport } from "./toolservers.mjs";
import { cpus, loadavg } from "node:os";
import { cleanupDue, RETRY_MS, readTrashPandaLive, writeInCharge } from "./trash-panda.mjs";

/**
 * One JSON line per event to the log file, rotated to <logPath>.1 past logMaxBytes, so a remote reader
 * tails one bounded file. A terminal also sees each line; the launchd job's stdout file keeps only crashes
 * and the lines the log file refused.
 */
export function makeLogger(cfg, out = process.stdout) {
	if (cfg.logPath) mkdirSync(dirname(cfg.logPath), { recursive: true });
	// launchd's stdout file is on the same disk as the log: its failed write must not end the process either.
	out.on?.("error", () => {});
	return (fields) => {
		const line = JSON.stringify({ at: new Date().toISOString(), ...fields });
		if (!cfg.logPath || out.isTTY) out.write(`${line}\n`);
		if (!cfg.logPath) return;
		try {
			if (statSync(cfg.logPath).size >= (cfg.logMaxBytes ?? 5 * 1024 * 1024)) renameSync(cfg.logPath, `${cfg.logPath}.1`);
		} catch {}
		try {
			appendFileSync(cfg.logPath, `${line}\n`);
		} catch {
			if (!out.isTTY) out.write(`${line}\n`); // a terminal has the line already
		}
	};
}

/**
 * What held the CPU and memory when the Mac turned hot: bulk runs and other programs, by short label.
 * `latest` is the minute's memory reading: fseventsd's size and the tool servers in many copies.
 */
export function hotReport(procs, cfg, top = 5, latest = null, cwdOf = undefined) {
	const runs = findRuns(procs, cfg);
	const topRuns = [...runs].sort((a, b) => b.cpu - a.cpu).slice(0, top);
	// One read of the working folders names every listed run.
	const cwds = cwdOf && topRuns.length ? cwdOf(topRuns.map((r) => mainProc(r).pid)) : new Map();
	const bulkRuns = topRuns.map((r) => ({ run: runName(r, { cwdOf: () => cwds }), cpu: Math.round(r.cpu), processes: r.pids.length }));
	// A program with a process inside a bulk run is bulk work; the rest Virama never touches.
	const inRuns = new Set(runs.flatMap((r) => r.pids));
	const byProgram = new Map();
	for (const p of procs) {
		const k = label(p.command);
		const e = byProgram.get(k) ?? { program: k, cpu: 0, memMb: 0, processes: 0 };
		e.cpu += p.cpu || 0;
		e.memMb += (p.rssKb || 0) / 1024;
		e.processes++;
		if (inRuns.has(p.pid)) e.bulk = true;
		byProgram.set(k, e);
	}
	const all = [...byProgram.values()].map((e) => ({ ...e, cpu: Math.round(e.cpu), memMb: Math.round(e.memMb) }));
	const topPrograms = [...all].sort((a, b) => b.cpu - a.cpu).slice(0, top);
	// Pausing frees no memory, so under memory pressure the person needs the memory holders.
	const topMemory = [...all].sort((a, b) => b.memMb - a.memMb).slice(0, top);
	// Spotlight's indexer, named whatever its rank, so a redline it causes shows it.
	const indexerCpu = Math.round(procs.reduce((sum, p) => sum + (/^(mds|mds_stores)$/.test(label(p.command)) ? p.cpu || 0 : 0), 0));
	// The file-event service grew past 4 GB on 2026-11-29: its size is always printed, whatever its rank.
	return { bulkRuns, topPrograms, topMemory, indexerCpu, fseventsdMb: latest?.fseventsdMb ?? null, toolServers: latest?.toolServers ?? null };
}

export function createDaemon(initial, deps = {}) {
	// With a live reload every part holds this one object, so a changed setting reaches each of them.
	const cfg = deps.reloadConfig ? { ...initial } : initial;
	const takeLock = deps.takeLock ?? (() => takeInstanceLock(cfg.lockPath));
	let release = null; // the one-Virama lock: held once this process may act
	const log = deps.log ?? makeLogger(cfg);
	const readProcs = deps.readProcesses ?? readProcesses;
	const sys = deps.sys ?? realSys;
	const actors = deps.actors ?? new Actors({ cfg, readProcesses: readProcs, sys, log });
	const hooks = createHooks(cfg, { sys, log, getuid: deps.getuid });
	const readTopText = deps.readTop ?? readTop;
	// The one `top` reader: the minute's reading feeds fseventsd too, so `top` runs once a minute, not twice.
	const readFseventsdMb = async () => {
		const text = await readTopText();
		return text === null ? null : memoryReading(text).fseventsdMb;
	};
	const fseventsd = createFseventsd(cfg, { sys, log, readMb: readFseventsdMb, now: deps.now, later: deps.later });
	const readCpu = deps.readCpu ?? cpuMeter();
	// One sysctl process each check serves pressure, swap and memory: read on first use, dropped when the check ends.
	const readValues = deps.readSysctl ?? readSysctl;
	let values = null;
	const sample = () => (values ??= readValues());
	const readPressure = deps.readPressure ?? (() => memoryPressure(sample()));
	let state = initialState();
	let lastVerdict = null;
	let pressureWarned = false;
	const readSwap = deps.readSwap ?? (() => swapUsedPct(sample()));
	const readMemory = deps.readMemory ?? (() => memoryUse(sample()));
	let swapHigh = false;
	let lastActAt = -Infinity;
	let lastCapAt = -Infinity;
	let lastReadingAt = -Infinity;
	let lastLeversAt = -Infinity;
	const openFiles = deps.openFiles ?? readOpenFiles;
	let latest = null; // the minute's memory reading: { fseventsdMb, toolServers }
	let refreshing = null;
	let lastServersKey = "";
	const recentCpu = []; // the last 10 s of readings, for the minute line's CPU
	const now = deps.now ?? (() => Date.now());
	// Pacing uses a clock that never jumps: setting the wall clock back must not freeze every step.
	const mono = deps.mono ?? deps.now ?? (() => performance.now());
	const readDisk = deps.readDisk ?? diskFreePct;
	let inCharge = false; // only the live daemon (instance lock held, not a dry run) signals trash-panda
	let memHotStreak = 0;
	let cleanup = null; // the start in flight: one at a time
	let nextCleanupAt = -Infinity;
	let lastMemoryAt = -Infinity;
	// Memory-hot spells: one line each when it ends, and a check of the last days' lines at start, then daily.
	const spells = spellTracker(cfg);
	const readLines = deps.readLog ?? (() => (cfg.logPath ? readLog(cfg.logPath) : []));
	let lastSpellCheckAt = -Infinity;
	let orphanSweeps = 0; // quiet orphan sweeps since the last minute reading, which records their count

	/** With runTrashPanda on: Virama's disk reading for the screen, the in-charge signal, and at most one cleanup start. */
	function trashPanda(pressure) {
		const tp = readTrashPandaLive(cfg.trashPandaDir);
		const d = readDisk();
		memHotStreak = pressure >= 2 ? memHotStreak + 1 : 0;
		if (inCharge) {
			try {
				writeInCharge(cfg.trashPandaDir, { nowMs: now(), ttlSec: Math.min(3600, Math.max(60, cfg.intervalSec * 3)) });
			} catch {}
		}
		let started = null;
		if (!cleanup && mono() >= nextCleanupAt) {
			const due = cleanupDue({ freePct: d?.freePct, live: tp, memoryHot: memHotStreak >= cfg.holdChecks, whenMemoryHot: cfg.trashPandaWhenMemoryHot, nowMs: now(), lastMemoryAt });
			if (due) {
				nextCleanupAt = mono() + RETRY_MS;
				if (due.reason === "memory-hot") lastMemoryAt = now();
				started = cleanup = actors.startTrashPanda(due.reason, { worktreesOnly: !!due.worktreesOnly }).finally(() => {
					cleanup = null;
				});
			}
		}
		const disk = d && { freePct: Math.round(d.freePct * 10) / 10, freeBytes: d.freeBytes, lowPct: tp?.marks?.lowPct ?? null, criticalPct: tp?.marks?.criticalPct ?? null };
		return { disk, started };
	}

	/**
	 * The minute's memory reading, beside the checks and one at a time: `top` and `lsof` never run inside a
	 * check. A change in the tool servers over the mark is logged, so `virama watch` shows it.
	 */
	function refresh() {
		refreshing ??= (async () => {
			try {
				const text = await readTopText();
				const reading = text === null ? null : memoryReading(text);
				fseventsd.sample(reading ? reading.fseventsdMb : null);
				const toolServers = await toolServerReport(readProcs(), { warn: cfg.toolServerCopiesWarn, mem: reading?.byPid ?? null, now: now(), openFiles });
				latest = { fseventsdMb: reading ? reading.fseventsdMb : (latest?.fseventsdMb ?? null), toolServers };
				const key = toolServers.map((g) => `${g.program}:${g.copies}:${g.neverConnected}`).join(",");
				if (key !== lastServersKey) log({ action: "tool-servers", warnAt: cfg.toolServerCopiesWarn, groups: toolServers });
				lastServersKey = key;
			} catch (e) {
				log({ action: "error", result: `memory reading: ${String(e?.message ?? e).slice(0, 200)}` });
			} finally {
				refreshing = null;
			}
		})();
		return refreshing;
	}

	/**
	 * Apply a changed settings file. The record, log and verdict paths keep their values until a restart, so no
	 * pause is lost. Watch only resumes every paused run before it starts, and ends only with the instance lock.
	 */
	function reload() {
		const changed = deps.reloadConfig?.();
		if (!changed) return;
		if (changed.error) return log({ action: "config", result: `kept the last good settings: ${changed.error}` });
		const { statePath, logPath, verdictPath } = cfg;
		const next = { ...changed.cfg, statePath, logPath, verdictPath };
		if (next.dryRun !== cfg.dryRun) {
			if (next.dryRun) {
				actors.resume({ all: true, why: "watch only turned on" });
				inCharge = false;
			} else {
				release ??= takeLock();
				if (!release) next.dryRun = true;
				inCharge = !next.dryRun;
			}
			actors.lowered?.clear(); // a run "lowered" in watch only was never lowered
		}
		Object.assign(cfg, next);
		log({ action: "config", result: "reloaded" });
	}

	function check() {
		values = null;
		reload();
		const cpu = readCpu();
		const p = readPressure();
		if (!p.ok && !pressureWarned) {
			log({ action: "sensor", result: "memory pressure unreadable; counting it as green" });
			pressureWarned = true;
		}
		// Swap filling while pressure reads green means memory was tight a moment ago: log the edge only.
		const swap = readSwap();
		if (swap !== null && (swap >= 80) !== swapHigh) {
			swapHigh = swap >= 80;
			log({ action: "swap", result: swapHigh ? "swap above 80%" : "swap back under 80%", swapPct: Math.round(swap) });
		}
		// Only runs paused for an incident or by hand wait on a cool-down; cap holds wait on their kind.
		const pausedCount = (actors.incidentPaused?.() ?? actors.paused()).length;
		const canAct = mono() - lastActAt >= cfg.actSec * 1000;
		recentCpu.push(cpu);
		if (recentCpu.length > Math.max(1, Math.round(10 / cfg.intervalSec))) recentCpu.shift();
		const { state: next, action } = decide(state, { cpu, pressure: p.level }, cfg, pausedCount, canAct);
		state = next;
		const tp = cfg.runTrashPanda ? trashPanda(p.level) : { disk: null, started: null };
		// The person's scripts start and are never waited on, so a slow one never delays a check.
		hooks({ cpu, pressure: p.level });
		const spell = spells(p.level, now());
		if (spell) log(spellLine(readLines(), spell));
		// The one live reading every viewer shows: no second sampler, so screens agree with Virama.
		// Written in a dry run too, so `virama watch` shows the dry run instead of "not running".
		if (cfg.livePath) {
			try {
				writeLive(cfg.livePath, {
					// What a screen needs to act: the command that runs Virama, its settings file and its version.
					command: deps.command,
					config: deps.configPath,
					version: deps.version,
					dryRun: cfg.dryRun || undefined,
					at: new Date(now()).toISOString(),
					cpu: Math.round(cpu),
					pressure: p.level,
					verdict: state.verdict,
					hotForSec: state.hotStreak * cfg.intervalSec,
					coolForSec: state.coolStreak * cfg.intervalSec,
					holdSec: cfg.holdSec,
					highMark: cfg.highMark,
					lowMark: cfg.lowMark,
					step: state.step,
					load: Math.round(loadavg()[0] * 10) / 10,
					cores: cpus().length,
					mem: readMemory(),
					swap: swap === null ? null : Math.round(swap),
					disk: tp.disk ?? undefined,
					fseventsd: fseventsd.state(),
				});
			} catch {}
		}
		// Written every check, so a reader can tell a live verdict from a stale one by the file's age.
		if (!cfg.dryRun) {
			try {
				writeVerdict(cfg.verdictPath, state.verdict);
			} catch {}
		}
		if (state.verdict !== lastVerdict) {
			// The first verdict of a life is a starting state, not a change: a restart forgets an open incident.
			log({ action: "verdict", verdict: state.verdict, cpu: Math.round(cpu), pressure: p.level, cause: state.cause, holdSec: cfg.holdSec, ...(lastVerdict === null ? { initial: true } : {}) });
			// fseventsd's size from the restart's own reading; the tool server reading fills in before its first.
			if (state.verdict === "hot") log({ action: "hot-report", ...hotReport(readProcs(), cfg, 5, latest, sys.cwdOf), fseventsdMb: fseventsd.state().mb ?? latest?.fseventsdMb ?? null });
			lastVerdict = state.verdict;
		}
		// A reading a minute, so a reader far away sees why the verdict is what it is, not only the word.
		if (mono() - lastReadingAt >= 60_000) {
			lastReadingAt = mono();
			const cpu10s = recentCpu.reduce((a, b) => a + b, 0) / recentCpu.length;
			log({ action: "reading", cpu10s: Math.round(cpu10s), pressure: p.level, verdict: state.verdict, cause: state.cause, highMark: cfg.highMark, lowMark: cfg.lowMark, holdSec: cfg.holdSec, step: state.step, swapPct: swap === null ? null : Math.round(swap), ...(orphanSweeps ? { orphanSweeps } : {}) });
			orphanSweeps = 0;
			// The minute's memory reading, fseventsd's included, in the background: top takes about a quarter second, too slow for every check.
			refresh();
			// Idle tool server copies, on the same minute while CPU or memory is hot.
			if (state.verdict === "hot") actors.idleToolServers?.(state.cause, { stillHot: () => state.verdict === "hot", openFiles, now: now() });
			// The opt-in automatic update: never while hot; the updater keeps its own once-a-day pace.
			if (cfg.autoUpdate && state.verdict !== "hot") deps.autoUpdate?.(cfg);
			if (mono() - lastSpellCheckAt >= 86_400_000) {
				lastSpellCheckAt = mono();
				const lines = readLines();
				log(spellCheck(lines, now()));
				// Each lever's sweeps and freed memory, and the hot minutes, of the last day.
				log(sweepDay(lines, now()));
			}
			// The opt-in daily counts, sent by a process of their own.
			if (cfg.metrics && !cfg.dryRun) deps.metrics?.(cfg);
		}
		if (action.kind === "step") actors.step(action.step, action.cause);
		else if (action.kind === "resume") actors.resume({ why: "cool" });
		if (action.kind === "step" || action.kind === "resume") lastActAt = mono();
		// The memory lever: at once when memory becomes the hot cause, then every endLeftoverTestsEverySec
		// while it stays the cause. A pass runs beside the checks and sees the cause change while at work.
		const memoryHot = () => state.verdict === "hot" && state.cause === "memory";
		if (!memoryHot()) lastLeversAt = -Infinity;
		else if (mono() - lastLeversAt >= cfg.endLeftoverTestsEverySec * 1000) {
			lastLeversAt = mono();
			actors.memoryLevers(state.cause, memoryHot).catch(() => {}); // the lever logs its own failure
		}
		// The per-kind cap keeps its own once-per-actSec pace, whatever the verdict.
		if (mono() - lastCapAt >= cfg.actSec * 1000) {
			lastCapAt = mono();
			// One read of the process table serves both, and only when one of them needs it.
			let table;
			const procs = () => (table ??= readProcs());
			actors.capCheck({ hot: state.verdict === "hot", procs });
			// Orphans on the same pace, between incidents too: a push check that exits mid-run leaves its pool spawning tests.
			if (cfg.endOrphans) {
				actors.orphanSweep?.(procs());
				orphanSweeps++;
			}
		}
		return { cpu, pressure: p.level, state, action, cleanup: tp.started };
	}

	function start() {
		// One Virama per Mac: a second one would double every step and resume the first one's pauses.
		if (!cfg.dryRun) {
			release = takeLock();
			if (!release) {
				log({ action: "error", result: "another Virama is already running; this one exits" });
				process.exit(1);
			}
		}
		process.on("exit", () => release?.());
		inCharge = !cfg.dryRun;
		// A crash or reboot may have left runs stopped: free them before anything else.
		// Cap holds stay held: the cap check releases each when its kind has room, so a restart does not churn them.
		if (actors.paused().length) actors.resume({ all: true, keepCapHolds: true, why: "start: resuming runs left from before" });
		log({ action: "start", highMark: cfg.highMark, lowMark: cfg.lowMark, intervalSec: cfg.intervalSec, dryRun: cfg.dryRun });
		let every = cfg.intervalSec;
		const tick = () => {
			try {
				check();
			} catch (e) {
				log({ action: "error", result: String(e?.message ?? e).slice(0, 300) });
			}
			if (cfg.intervalSec !== every) {
				every = cfg.intervalSec;
				clearInterval(timer);
				timer = setInterval(tick, every * 1000);
			}
		};
		let timer = setInterval(tick, every * 1000);
		const stop = (sig) => {
			clearInterval(timer);
			inCharge = false; // the in-charge signal goes old, so trash-panda's own triggers work again
			// Never leave work frozen behind us.
			try {
				actors.resume({ all: true, why: `stop: ${sig}` });
			} catch {}
			log({ action: "stop", signal: sig });
			(deps.exit ?? process.exit)(0);
		};
		// A hangup (the terminal that ran Virama closed) would end it with runs still stopped: it stops like the rest.
		for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => stop(sig));
		return { check, stop: () => stop("api") };
	}

	return { check, start, actors, refresh };
}

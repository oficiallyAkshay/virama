// Loads and checks Virama's settings. Every value has a default, so an empty file works.

import { readFileSync, statSync } from "node:fs";
import { writeAtomic } from "./record.mjs";

export const MARK_MIN = 40;
export const MARK_MAX = 95;

export const DEFAULTS = Object.freeze({
	highMark: 90, // CPU percent that counts as hot
	lowMark: 70, // CPU percent that counts as cool again
	intervalSec: 1, // seconds between readings
	actSec: 10, // at most one step or resume this often, so each step's effect shows before the next
	holdSec: 30, // how long a reading must hold before it counts
	memCoolSec: 120, // how long memory pressure must hold green before a memory-hot spell ends
	statePath: null, // pause record; null = <home>/.virama/paused.json
	verdictPath: null, // the "hot"/"cool" file, written every check; null = <home>/.virama/verdict
	logPath: null, // JSON-lines log of verdicts, actions and a reading a minute; null = <home>/.virama/log.jsonl
	logMaxBytes: 5 * 1024 * 1024, // the log rotates to <logPath>.1 past this size
	deadWorkCommand: null, // e.g. ["zclean", "--yes"]; run in step 1 when set
	endOrphans: false, // end bulk runs that lost their owner (launchd adopted them or a process above them), at step 1 and every actSec
	orphanGraceSec: 120, // an orphaned run must be at least this old
	orphanKillSec: 10, // an orphan still alive this long after the polite stop is force-ended
	quitApps: [], // desktop apps asked to quit in step 2
	bulk: [], // regex sources: a process whose command matches starts a bulk run
	neverTouch: [], // regex sources: a run whose tree holds a match is never lowered or paused
	lowerOnly: ["(^|/)git( |$)"], // regex sources: a run holding a match is lowered, never paused
	lowerOnlyUnder: [], // regex sources: a run started under a matching ancestor (e.g. an agent session) is lowered, never paused
	pauseForeground: false, // runs attached to a terminal's foreground group are lowered only
	kindCaps: {}, // bulk pattern source -> most runs of that kind left running at once; extras are paused
	runTrashPanda: false, // start trash-panda cleanups for low disk, its schedule and hot memory, and take charge of its triggers
	trashPandaWhenMemoryHot: true, // with runTrashPanda, hot memory starts a worktrees-only cleanup
	endLeftoverTests: true, // while hot on memory: end `node --test` runs whose Claude Code session has ended
	endLeftoverTestsEverySec: 300, // how often that lever runs again while memory stays the hot cause
	toolServerCopiesWarn: 6, // report a tool server program running in at least this many copies
	endIdleToolServers: true, // while hot: end idle tool server copies over 10 minutes old while another copy is connected
	onHot: null, // e.g. ["/path/to/script"]: run when CPU or memory turns hot and the Mac was cold
	onCPUHot: null, // run when CPU turns hot (at highMark for holdSec)
	onRAMHot: null, // run when memory turns hot (pressure yellow or red for holdSec)
	onCold: null, // run when CPU and memory are both cold again
	onCPUCold: null, // run when CPU turns cold (under lowMark for holdSec)
	onRAMCold: null, // run when memory turns cold (pressure green for holdSec)
	scriptTimeoutSec: 60, // a script still running this long is ended, with every process it started
	fseventsdRestart: true, // restart fseventsd past fseventsdRestartMb (needs `virama install-agent --fseventsd-restart`)
	fseventsdRestartMb: 500, // fseventsd memory, compressed memory included, that triggers a restart
	fseventsdLogMb: 100, // fseventsd memory past which its log lines are saved, once per crossing
	fseventsdRestartMinGapSec: 3600, // at most one restart attempt this often
	spotlightExclude: null, // folders kept out of Spotlight; null = each git checkout (or the folder of only checkouts that holds it), ~/.claude, ~/.npm and ~/.cache; [] = none (the Mac app's Spotlight setting adds them)
	nodePath: null, // the Node the launchd job and the update run, by full path; null = the one the saved job already runs
	autoUpdate: false, // the always-on job installs a newer version by itself, at most once a day, never while hot
	metrics: false, // anonymous counts, once a day; every field is listed in docs/telemetry.md
	dryRun: false,
});

export const SCRIPT_KEYS = Object.freeze(["onHot", "onCPUHot", "onRAMHot", "onCold", "onCPUCold", "onRAMCold"]);

// Always protected, whatever the config says.
export const BUILT_IN_NEVER_TOUCH = Object.freeze([
	"^/System/",
	"^/usr/libexec/",
	"^/sbin/",
	"(^|/)launchd( |$)",
	"(^|/)WindowServer( |$)",
	"(^|/)kernel_task( |$)",
	"com\\.apple\\.Virtualization",
	"(^|/)(qemu|limactl|colima)( |$)",
	"virama",
]);

export class ConfigError extends Error {}

function checkMark(name, v) {
	if (typeof v !== "number" || !Number.isFinite(v)) throw new ConfigError(`${name} must be a number`);
	if (v < MARK_MIN || v > MARK_MAX) throw new ConfigError(`${name} must be between ${MARK_MIN} and ${MARK_MAX}, got ${v}`);
}

// A pattern starting "program:" is matched against the program and its first argument only
// (e.g. "node /x/run.mjs"), never the rest of the command line.
function checkPatterns(name, list) {
	if (!Array.isArray(list)) throw new ConfigError(`${name} must be a list`);
	return list.map((src) => {
		if (typeof src !== "string" || src === "") throw new ConfigError(`${name} holds an empty or non-text entry`);
		const program = src.startsWith("program:");
		const body = program ? src.slice("program:".length) : src;
		if (body === "") throw new ConfigError(`${name} holds an empty program: pattern`);
		let re;
		try {
			re = new RegExp(body);
		} catch (e) {
			throw new ConfigError(`${name} holds a bad pattern ${JSON.stringify(src)}: ${e.message}`);
		}
		re.programOnly = program;
		re.src = src; // the source as written, which names the run's kind
		return re;
	});
}

/** Merge raw settings over the defaults and check them. Throws ConfigError on any bad value. */
export function resolveConfig(raw = {}, { home = process.env.HOME ?? "." } = {}) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError("config must be an object");
	const known = new Set(Object.keys(DEFAULTS));
	for (const k of Object.keys(raw)) if (!known.has(k)) throw new ConfigError(`unknown setting ${k}`);
	const c = { ...DEFAULTS, ...raw };
	checkMark("highMark", c.highMark);
	checkMark("lowMark", c.lowMark);
	if (c.lowMark >= c.highMark) throw new ConfigError("lowMark must be below highMark");
	for (const k of ["intervalSec", "holdSec", "memCoolSec", "actSec"]) {
		if (!Number.isInteger(c[k]) || c[k] < 1) throw new ConfigError(`${k} must be a whole number of seconds, 1 or more`);
	}
	if (c.holdSec < c.intervalSec) throw new ConfigError("holdSec must be at least intervalSec");
	if (c.memCoolSec < c.holdSec) throw new ConfigError("memCoolSec must be at least holdSec");
	if (c.actSec < c.intervalSec) throw new ConfigError("actSec must be at least intervalSec");
	if (!Array.isArray(c.quitApps) || c.quitApps.some((a) => typeof a !== "string" || a === "")) {
		throw new ConfigError("quitApps must be a list of app names");
	}
	if (c.spotlightExclude !== null && (!Array.isArray(c.spotlightExclude) || c.spotlightExclude.some((p) => typeof p !== "string" || !/^~?\//.test(p)))) {
		throw new ConfigError("spotlightExclude must be null or a list of folders starting with / or ~/");
	}
	if (c.nodePath !== null && (typeof c.nodePath !== "string" || !c.nodePath.startsWith("/"))) throw new ConfigError("nodePath must be null or a full path to node");
	for (const k of ["endOrphans", "endLeftoverTests", "endIdleToolServers", "runTrashPanda", "trashPandaWhenMemoryHot", "autoUpdate", "metrics"]) {
		if (typeof c[k] !== "boolean") throw new ConfigError(`${k} must be true or false`);
	}
	if (!Number.isInteger(c.endLeftoverTestsEverySec) || c.endLeftoverTestsEverySec < 60) throw new ConfigError("endLeftoverTestsEverySec must be a whole number, 60 or more");
	if (!Number.isInteger(c.toolServerCopiesWarn) || c.toolServerCopiesWarn < 2) throw new ConfigError("toolServerCopiesWarn must be a whole number, 2 or more");
	if (!Number.isInteger(c.orphanGraceSec) || c.orphanGraceSec < 0) throw new ConfigError("orphanGraceSec must be a whole number");
	if (!Number.isInteger(c.orphanKillSec) || c.orphanKillSec < 1) throw new ConfigError("orphanKillSec must be a whole number, 1 or more");
	if (c.deadWorkCommand !== null && (!Array.isArray(c.deadWorkCommand) || c.deadWorkCommand.length === 0)) {
		throw new ConfigError("deadWorkCommand must be null or a non-empty list, e.g. [\"zclean\", \"--yes\"]");
	}
	for (const k of SCRIPT_KEYS) {
		if (c[k] !== null && (!Array.isArray(c[k]) || c[k].length === 0 || c[k].some((a) => typeof a !== "string" || a === ""))) {
			throw new ConfigError(`${k} must be null or a non-empty list, e.g. ["/path/to/script"]`);
		}
	}
	for (const k of ["scriptTimeoutSec", "fseventsdRestartMb", "fseventsdLogMb", "fseventsdRestartMinGapSec"]) {
		if (!Number.isInteger(c[k]) || c[k] < 1) throw new ConfigError(`${k} must be a whole number, 1 or more`);
	}
	if (typeof c.fseventsdRestart !== "boolean") throw new ConfigError("fseventsdRestart must be true or false");
	if (c.fseventsdRestartMb < c.fseventsdLogMb) throw new ConfigError("fseventsdRestartMb must not be below fseventsdLogMb");
	if (c.kindCaps === null || typeof c.kindCaps !== "object" || Array.isArray(c.kindCaps)) {
		throw new ConfigError("kindCaps must be an object of bulk pattern to cap");
	}
	for (const [kind, cap] of Object.entries(c.kindCaps)) {
		if (!Array.isArray(c.bulk) || !c.bulk.includes(kind)) throw new ConfigError(`kindCaps names ${JSON.stringify(kind)}, which is not in the bulk list`);
		if (!Number.isInteger(cap) || cap < 1) throw new ConfigError(`kindCaps for ${JSON.stringify(kind)} must be a whole number, 1 or more`);
	}
	if (c.logPath !== null && (typeof c.logPath !== "string" || c.logPath === "")) throw new ConfigError("logPath must be null or a file path");
	if (!Number.isInteger(c.logMaxBytes) || c.logMaxBytes < 1024) throw new ConfigError("logMaxBytes must be a whole number, 1024 or more");
	const dir = `${home}/.virama`;
	return Object.freeze({
		...c,
		kindCaps: Object.freeze({ ...c.kindCaps }),
		statePath: c.statePath ?? `${dir}/paused.json`,
		verdictPath: c.verdictPath ?? `${dir}/verdict`,
		logPath: c.logPath ?? `${dir}/log.jsonl`,
		bulkRe: checkPatterns("bulk", c.bulk),
		neverTouchRe: [...checkPatterns("neverTouch", c.neverTouch), ...BUILT_IN_NEVER_TOUCH.map((s) => new RegExp(s))],
		lowerOnlyRe: checkPatterns("lowerOnly", c.lowerOnly),
		lowerOnlyUnderRe: checkPatterns("lowerOnlyUnder", c.lowerOnlyUnder),
		holdChecks: Math.ceil(c.holdSec / c.intervalSec),
		memCoolChecks: Math.ceil(c.memCoolSec / c.intervalSec),
		livePath: `${dir}/live.json`,
		lockPath: `${dir}/virama.pid`,
		updatePath: `${dir}/update.json`,
		trashPandaDir: `${home}/.trash-panda`,
		homeDir: home,
	});
}

export function loadConfig(path, opts) {
	if (!path) return resolveConfig({}, opts);
	let raw;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (e) {
		throw new ConfigError(`cannot read config ${path}: ${e.message}`);
	}
	return resolveConfig(raw, opts);
}

/** A value typed on the command line: "on" and "off" for a switch, else JSON, else the words themselves. */
export function parseValue(key, text) {
	if (typeof DEFAULTS[key] === "boolean" && (text === "on" || text === "off")) return text === "on";
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

/**
 * Write one setting into the settings file, every other key kept, in one rename. The whole result is checked
 * first, so a bad value or a file that cannot be read changes nothing. Throws ConfigError.
 */
export function setSetting(path, key, value, opts) {
	let raw = {};
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (e) {
		if (e.code !== "ENOENT") throw new ConfigError(`cannot read config ${path}: ${e.message}`);
	}
	const next = { ...raw, [key]: value };
	resolveConfig(next, opts);
	writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
}

/**
 * The live reload: returns a function the daemon calls each check. It answers null while the file is as it was
 * (or is gone), { cfg } when it changed, and { error } once for a change that cannot be used.
 */
export function configWatcher(path, overrides = {}, opts) {
	const stamp = () => {
		try {
			const s = statSync(path);
			return `${s.mtimeMs}:${s.size}:${s.ino}`;
		} catch {
			return null;
		}
	};
	let seen = stamp();
	return () => {
		const now = stamp();
		if (now === null || now === seen) return null;
		seen = now;
		try {
			const cfg = loadConfig(path, opts);
			return { cfg: Object.keys(overrides).length ? Object.freeze({ ...cfg, ...overrides }) : cfg };
		} catch (e) {
			return { error: e.message };
		}
	};
}

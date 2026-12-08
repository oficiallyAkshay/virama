// Running trash-panda: which copy to start, when a cleanup is due, and the signal that Virama is in charge.
// Its marks, schedule and switches are read from trash-panda's own live file, never copied into Virama's settings.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { writeLive } from "./record.mjs";

export const RETRY_MS = 60_000; // after any start, refused or not, the next waits this long
export const MEMORY_EVERY_MS = 5 * 60_000; // hot memory starts a cleanup at once, then at most this often
const RUNNING_FRESH_MS = 10 * 60_000; // a "running" live file older than this is a run that died, not one in progress

export function readTrashPandaLive(dir) {
	try {
		return JSON.parse(readFileSync(`${dir}/live.json`, "utf8"));
	} catch {
		return null;
	}
}

/** The exact copy in Virama's own node_modules, or null when the package is not installed. */
export function ownTrashPandaScript() {
	try {
		return createRequire(import.meta.url).resolve("@oficiallyakshay/trash-panda/scripts/claude-leftovers-cleanup.mjs");
	} catch {
		return null;
	}
}

/**
 * The command that starts trash-panda, by full paths (launchd has no PATH): the copy its setup saved in
 * `command`, so only one version cleans and its updates apply; else a Node by its full path and Virama's own copy.
 */
export function trashPandaCommand(live, { ownScript, node = process.execPath, exists = existsSync } = {}) {
	const saved = live?.command;
	if (Array.isArray(saved) && saved.length >= 2 && saved.every((p) => typeof p === "string" && p !== "" && exists(p))) return [...saved];
	return ownScript ? [node, ownScript] : null;
}

/** Start argv with the one runner, `sys.run`, and resolve to what its onExit reports (an exit code, a signal, "timeout" or "error"), or null when it could not start. */
export const exitCodeOf = (sys, argv) =>
	new Promise((resolve) => {
		if (!sys.run(argv, { onExit: resolve })) resolve(null);
	});

/** A dead-work command that would start trash-panda, which runTrashPanda already runs. */
export const startsTrashPanda = (argv) => Array.isArray(argv) && argv.some((a) => /trash-panda|claude-leftovers-cleanup/.test(String(a)));

/**
 * The one cleanup due now, or null. Order: low disk, the schedule, hot memory.
 * `freePct` is Virama's own reading (null when it failed, which is never low).
 */
export function cleanupDue({ freePct, live, memoryHot, whenMemoryHot, nowMs, lastMemoryAt = -Infinity }) {
	const running = live?.state === "running" && nowMs - Date.parse(live.at) < RUNNING_FRESH_MS;
	if (running) return null;
	const low = live?.marks?.lowPct;
	const wait = live?.lowDiskWaitPct;
	if (live?.triggers?.lowDisk && typeof freePct === "number" && typeof low === "number" && freePct < low && (typeof wait !== "number" || freePct < wait)) {
		return { reason: "low-disk" };
	}
	if (live?.triggers?.schedule && live.nextRunAt && Date.parse(live.nextRunAt) <= nowMs) return { reason: "schedule" };
	if (whenMemoryHot && memoryHot && nowMs - lastMemoryAt >= MEMORY_EVERY_MS) return { reason: "memory-hot", worktreesOnly: true };
	return null;
}

/** trash-panda's automatic triggers wait while this is fresh and our process runs; stopping the writes lets it go old. */
export function writeInCharge(dir, { pid = process.pid, nowMs, ttlSec }) {
	writeLive(`${dir}/in-charge.json`, { format: 1, tool: "virama", pid, at: new Date(nowMs).toISOString(), ttlSec });
}

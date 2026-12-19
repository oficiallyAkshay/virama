// Virama's files: the pause record (written before every pause, so a restart can resume everything), the
// verdict and live files, the action log's reader, and the one-Virama lock.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isAlive as alive } from "./proc.mjs";

/** Write a whole file by one rename, so a reader never sees half of it. */
export function writeAtomic(path, text) {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, text);
	renameSync(tmp, path); // atomic on one volume
}

/** A JSON file's value, or null when it is missing or broken. */
export function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

/** The action log's lines as objects; a line that does not parse is skipped. */
export function parseLog(text) {
	return text.split("\n").flatMap((l) => {
		if (!l.trim()) return [];
		try {
			return [JSON.parse(l)];
		} catch {
			return [];
		}
	});
}

/**
 * The whole action log, the rotated file first, so a window across a rotation reads whole. `seen.bytes` gets
 * the size read from the current file, so a reader that follows the log goes on from there.
 */
export function readLog(path, seen = {}) {
	seen.bytes = 0;
	return [`${path}.1`, path].flatMap((f) => {
		try {
			const text = readFileSync(f, "utf8");
			if (f === path) seen.bytes = Buffer.byteLength(text);
			return parseLog(text);
		} catch {
			return [];
		}
	});
}

export function readRecord(path) {
	try {
		const data = JSON.parse(readFileSync(path, "utf8"));
		return Array.isArray(data.runs) ? data : { runs: [] };
	} catch {
		return { runs: [] };
	}
}

export const writeRecord = (path, record) => writeAtomic(path, `${JSON.stringify(record, null, 2)}\n`);

export function writeVerdict(path, verdict) {
	if (path) writeAtomic(path, `${verdict}\n`);
}

export const writeLive = (path, data) => writeAtomic(path, `${JSON.stringify(data)}\n`);

/** How old the live file may be while Virama still counts as running: three readings, and never under a minute. */
export const liveMaxAgeMs = (intervalSec) => Math.max(60, intervalSec * 3) * 1000;

/**
 * Read, change and write the pause record under a lock, so a hand command and the daemon never
 * overwrite each other's entries. A lock older than 10 s is a dead holder's and is taken over.
 */
export function updateRecord(path, change) {
	const lock = `${path}.lock`;
	mkdirSync(dirname(path), { recursive: true });
	const until = Date.now() + 3000;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch {
			try {
				if (Date.now() - statSync(lock).mtimeMs > 10000) rmSync(lock, { recursive: true, force: true });
			} catch {}
			if (Date.now() > until) throw new Error("pause record is locked");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		}
	}
	try {
		const next = change(readRecord(path));
		if (next) writeRecord(path, next);
		return next;
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}

/** The start time `ps` prints for a process, or null when it cannot be read. */
export function processStart(pid) {
	try {
		const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		return out.trim().replace(/\s+/g, " ") || null;
	} catch {
		return null;
	}
}

/**
 * One Virama per Mac: a pid file that holds the holder's number and start time. The holder keeps
 * the lock only while a live process has that number and that start time, so a number the system
 * gave to another program later never keeps Virama down. Returns null when taken, else a release function.
 */
export function takeInstanceLock(path, pid = process.pid, isAlive = alive, startOf = processStart) {
	mkdirSync(dirname(path), { recursive: true });
	try {
		const [num, ...rest] = readFileSync(path, "utf8").trim().split(" ");
		const held = Number(num);
		const savedStart = rest.join(" ");
		if (held && held !== pid && isAlive(held)) {
			const liveStart = savedStart ? startOf(held) : null;
			// A file without a start time is from an older Virama: its live holder keeps it.
			// An unreadable start time keeps it too; only a different start time is a reused number.
			if (!savedStart || !liveStart || liveStart === savedStart) return null;
		}
	} catch {}
	const ownStart = startOf(pid);
	writeFileSync(path, `${pid}${ownStart ? ` ${ownStart}` : ""}\n`);
	return () => {
		try {
			if (Number(readFileSync(path, "utf8").trim().split(" ")[0]) === pid) rmSync(path, { force: true });
		} catch {}
	};
}

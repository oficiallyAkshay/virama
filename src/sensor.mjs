// Reads CPU use from kernel tick counters (no subprocess) and macOS's memory figures from one sysctl call.

import { execFileSync } from "node:child_process";
import { statfsSync } from "node:fs";
import { cpus, homedir } from "node:os";

function totals() {
	let busy = 0;
	let all = 0;
	for (const c of cpus()) {
		const t = c.times;
		const sum = t.user + t.nice + t.sys + t.idle + t.irq;
		busy += sum - t.idle;
		all += sum;
	}
	return { busy, all };
}

/** Returns a function that gives CPU use in percent since its previous call. */
export function cpuMeter(read = totals) {
	let last = read();
	return () => {
		const now = read();
		const dAll = now.all - last.all;
		const dBusy = now.busy - last.busy;
		last = now;
		return dAll > 0 ? Math.max(0, Math.min(100, (dBusy / dAll) * 100)) : 0;
	};
}

/** The sysctl names one check reads, all in one call. */
export const SYSCTL_NAMES = ["kern.memorystatus_vm_pressure_level", "vm.swapusage", "kern.memorystatus_level", "hw.memsize"];

function runSysctl(names) {
	try {
		return execFileSync("sysctl", names, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	} catch (e) {
		// One unknown name fails the call but the others still print.
		return typeof e?.stdout === "string" ? e.stdout : "";
	}
}

/** One sysctl process for every name a check needs: a Map from name to its text value. */
export function readSysctl(run = runSysctl) {
	const values = new Map();
	for (const line of String(run(SYSCTL_NAMES) ?? "").split("\n")) {
		const i = line.indexOf(": ");
		if (i > 0) values.set(line.slice(0, i), line.slice(i + 2).trim());
	}
	return values;
}

/** 1 normal, 2 warning, 4 critical. A read failure counts as normal and is reported. */
export function memoryPressure(values = readSysctl()) {
	const raw = values.get("kern.memorystatus_vm_pressure_level");
	const v = raw === undefined || raw === "" ? NaN : Number(raw);
	const ok = [1, 2, 4].includes(v);
	return { level: ok ? v : 1, ok };
}

/** Swap in use as a percent of swap size, or null when unreadable. */
export function swapUsedPct(values = readSysctl()) {
	const out = values.get("vm.swapusage") ?? "";
	const total = Number(/total = ([\d.]+)M/.exec(out)?.[1]);
	const used = Number(/used = ([\d.]+)M/.exec(out)?.[1]);
	return total > 0 ? (used / total) * 100 : null;
}

/** Free space on the data volume (the home folder's), or null when unreadable: a failed reading is never low. */
export function diskFreePct(path = homedir(), statfs = statfsSync) {
	try {
		const s = statfs(path);
		const total = s.blocks * s.bsize;
		const free = s.bavail * s.bsize;
		return total > 0 ? { freePct: (free / total) * 100, freeBytes: free } : null;
	} catch {
		return null;
	}
}

/** Memory in use, the way macOS counts it (100 minus its free-memory level), with the GB it stands for. */
export function memoryUse(values = readSysctl()) {
	const freeRaw = values.get("kern.memorystatus_level");
	const free = freeRaw === undefined || freeRaw === "" ? NaN : Number(freeRaw);
	const total = Number(values.get("hw.memsize"));
	if (!(free >= 0 && free <= 100) || !(total > 0)) return null;
	const usedPct = 100 - free;
	return { usedPct, usedGb: (total * usedPct) / 100 / 2 ** 30, totalGb: total / 2 ** 30 };
}

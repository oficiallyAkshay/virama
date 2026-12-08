// Anonymous counts, off by default: one event a day, sent by a process of its own so no check ever waits for
// the network. EVENTS lists every field and the only values it may hold; `clean` drops anything else, so no
// path, name or text can leave. docs/telemetry.md lists the same fields and a test compares the two.
// Network: one host, PostHog Cloud US.

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, setSetting } from "./config.mjs";

export const ENDPOINT = "https://us.i.posthog.com/i/v0/e/";
// PostHog's public, write-only project key: anyone may read it, and it can only add events.
export const KEY = "phc_BGLN5bXDwYbwdzkzci7L2tNbyWXtUfwokDRhP6TG5w2Q";
export const DOC_URL = "https://github.com/oficiallyAkshay/virama/blob/main/docs/telemetry.md";
export const TIMEOUT_MS = 3000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const APP_NAME = "Virama.app";
export const COMMON = Object.freeze({ product: "virama", schema_version: 1, $process_person_profile: false, $geoip_disable: true });

const isBool = (v) => typeof v === "boolean";
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isVersion = (v) => typeof v === "string" && /^\d{1,4}(\.\d{1,4}){0,2}(-[a-z]{1,10}\.\d{1,4})?$/.test(v);

/** Every event, each field, and the check its value must pass. */
export const EVENTS = {
	daily_report: {
		version: isVersion,
		macos: isVersion,
		runs_held: isCount,
		hot_spells: isCount,
		busy_minutes: isCount,
		high_mark_pct: isCount,
		low_mark_pct: isCount,
		auto_update_on: isBool,
		trash_panda_on: isBool,
		file_watcher_restart_on: isBool,
		end_orphans_on: isBool,
		app_installed: isBool,
	},
};

/** Only the listed fields with listed values; null for an unknown event. */
export function clean(name, props) {
	if (!Object.hasOwn(EVENTS, name)) return null;
	return Object.fromEntries(Object.entries(EVENTS[name]).flatMap(([field, ok]) => (ok(props[field]) ? [[field, props[field]]] : [])));
}

const configOf = (path, opts) => loadConfig(existsSync(path) ? path : undefined, opts);
const idPath = (cfg) => join(dirname(cfg.updatePath), "metrics-id");
const dailyPath = (cfg) => join(dirname(cfg.updatePath), "metrics-daily");

function readId(cfg) {
	try {
		return readFileSync(idPath(cfg), "utf8").trim() || null;
	} catch {
		return null;
	}
}

/** Save the choice; off also deletes the install id. */
export function setMetrics(configPath, on, opts) {
	setSetting(configPath, "metrics", on, opts);
	const cfg = configOf(configPath, opts);
	if (!cfg.metrics) for (const f of [idPath(cfg), dailyPath(cfg)]) rmSync(f, { force: true });
}

/** What `virama config metrics` prints. */
export function metricsStatus(configPath, opts) {
	const cfg = configOf(configPath, opts);
	if (!cfg.metrics) return "Metrics are off. Turn them on with: virama config metrics on";
	return `Metrics are on. Install id: ${readId(cfg) ?? "made at the first send"}. Every field: ${DOC_URL}`;
}

/** The log lines of the last day, from the log and its rotated copy. */
function lastDay(cfg, now) {
	return [`${cfg.logPath}.1`, cfg.logPath].flatMap((file) => {
		let text;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			return [];
		}
		return text.split("\n").flatMap((l) => {
			try {
				const line = JSON.parse(l);
				return Date.parse(line.at) >= now - DAY_MS ? [line] : [];
			} catch {
				return [];
			}
		});
	});
}

/** What the daily report says: counts from the log, switches from the settings. */
export function dailyFacts({ cfg, now = Date.now(), version, execImpl = execFileSync, appDirs = ["/Applications", join(homedir(), "Applications")] }) {
	const lines = lastDay(cfg, now);
	let macos = null;
	try {
		macos = String(execImpl("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8", timeout: TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] })).trim();
	} catch {
		// not known: the field is left out
	}
	return {
		version,
		macos,
		runs_held: lines.filter((l) => (l.action === "pause-bulk" || l.action === "cap-pause") && l.result === "paused").length,
		hot_spells: lines.filter((l) => l.action === "verdict" && l.verdict === "hot").length,
		busy_minutes: lines.filter((l) => l.action === "reading" && l.verdict === "hot").length,
		high_mark_pct: cfg.highMark,
		low_mark_pct: cfg.lowMark,
		auto_update_on: cfg.autoUpdate,
		trash_panda_on: cfg.runTrashPanda,
		file_watcher_restart_on: cfg.fseventsdRestart,
		end_orphans_on: cfg.endOrphans,
		app_installed: appDirs.some((d) => existsSync(join(d, APP_NAME))),
	};
}

/** Send the daily report now, once; false when off or failed. Never throws. */
export async function send({ configPath, home, now = Date.now, version, fetchImpl = fetch, execImpl, endpoint = ENDPOINT, timeoutMs = TIMEOUT_MS }) {
	try {
		const opts = home ? { home } : undefined;
		const cfg = configOf(configPath, opts);
		if (!cfg.metrics) return false;
		const properties = clean("daily_report", dailyFacts({ cfg, now: now(), version, execImpl }));
		let id = readId(cfg);
		if (!id) {
			mkdirSync(dirname(idPath(cfg)), { recursive: true });
			writeFileSync(idPath(cfg), (id = randomUUID()));
		}
		// Turned off while the facts were read: nothing goes, and the id is removed.
		if (!configOf(configPath, opts).metrics) {
			rmSync(idPath(cfg), { force: true });
			return false;
		}
		const batch = [{ event: "daily_report", distinct_id: id, timestamp: new Date(now()).toISOString(), properties: { ...COMMON, ...properties } }];
		const res = await fetchImpl(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ api_key: KEY, batch }), redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
		return res.ok;
	} catch {
		return false;
	}
}

const script = join(dirname(dirname(fileURLToPath(import.meta.url))), "bin", "virama.mjs");

/** Start the sender in its own process, at most once a day (a failed try counts). Never waits, never throws. */
export function maybeSendDaily({ cfg, now = Date.now, spawnImpl = spawn, args = [] }) {
	if (!cfg.metrics) return false;
	try {
		const since = now() - Date.parse(readFileSync(dailyPath(cfg), "utf8"));
		if (since >= 0 && since < DAY_MS) return false;
	} catch {
		// none sent yet
	}
	try {
		writeFileSync(dailyPath(cfg), new Date(now()).toISOString());
		const child = spawnImpl(process.execPath, [script, "_metrics", ...args], { detached: true, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
		return true;
	} catch {
		return false;
	}
}
